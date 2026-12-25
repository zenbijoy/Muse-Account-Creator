/**
 * gmailpool.js — Multiple Main (Creation) Gmail Account Pool.
 * ============================================================
 * Lets users add, connect (OAuth), manually switch, and automatically
 * rotate between multiple main Gmail accounts when one hits Meta OTP
 * rate limits, expired-code cooldowns, or connection errors.
 *
 * Stored locally in data/gmail-pool.json (never bundled in portable ZIP).
 * Backward-compatible: auto-seeds CREATOR_GMAIL pointing at
 * config/gmail-creator-token.json so existing single-account setups work
 * with zero reconfiguration.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const gmailLib = require("./gmail");

const DATA_DIR = path.join(__dirname, "..", "data");
const DEFAULT_POOL_FILE = path.join(DATA_DIR, "gmail-pool.json");
const DEFAULT_COOLDOWN_MS = 20 * 60 * 1000; // 20 min cooldown on rate limit / expired OTP

function poolFilePath() {
  return process.env.CREATOR_GMAIL_POOL_FILE || DEFAULT_POOL_FILE;
}

function safeId(email) {
  return String(email || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "account_" + Date.now();
}

function tokenFileFor(email, isLegacyDefault = false) {
  if (isLegacyDefault) return "gmail-creator-token.json";
  return `gmail-creator-${safeId(email)}.json`;
}

function readRaw() {
  const file = poolFilePath();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && Array.isArray(parsed.accounts)) {
      return {
        activeId: parsed.activeId || "",
        autoSwitch: parsed.autoSwitch !== false,
        rotatePerAccount: parsed.rotatePerAccount !== false,
        accounts: parsed.accounts,
      };
    }
  } catch { /* missing or invalid */ }
  return { activeId: "", autoSwitch: true, rotatePerAccount: true, accounts: [] };
}

function writeRaw(state) {
  const file = poolFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Ensures the pool is seeded with process.env.CREATOR_GMAIL when empty
 * so existing single-Gmail users keep their connected token automatically.
 */
function loadState() {
  const state = readRaw();
  const envGmail = String(process.env.CREATOR_GMAIL || "").trim().toLowerCase();
  if (state.accounts.length === 0 && envGmail) {
    const id = safeId(envGmail);
    state.accounts.push({
      id,
      email: envGmail,
      label: "Primary",
      tokenFile: tokenFileFor(envGmail, true),
      status: "active",
      cooldownUntil: 0,
      consecutiveErrors: 0,
      lastError: "",
      usedCount: 0,
      lastUsedAt: null,
      addedAt: new Date().toISOString(),
    });
    state.activeId = id;
    writeRaw(state);
  }
  return state;
}

function saveState(state) {
  writeRaw(state);
}

function addAccount({ email, label = "", makeActive = false }) {
  const clean = String(email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    throw new Error("Enter a valid Gmail address.");
  }
  const state = loadState();
  const existing = state.accounts.find((a) => a.email.toLowerCase() === clean);
  if (existing) {
    if (label) existing.label = String(label).trim();
    if (makeActive) state.activeId = existing.id;
    saveState(state);
    return existing;
  }
  const id = safeId(clean);
  const isFirst = state.accounts.length === 0;
  const legacyExists = fs.existsSync(gmailLib.tokenPath("creator", "gmail-creator-token.json"));
  const envMatch = String(process.env.CREATOR_GMAIL || "").trim().toLowerCase() === clean;
  const useLegacyFile = isFirst && (legacyExists || envMatch);
  const entry = {
    id,
    email: clean,
    label: String(label || "").trim(),
    tokenFile: tokenFileFor(clean, useLegacyFile),
    status: "active",
    cooldownUntil: 0,
    consecutiveErrors: 0,
    lastError: "",
    usedCount: 0,
    lastUsedAt: null,
    addedAt: new Date().toISOString(),
  };
  state.accounts.push(entry);
  if (!state.activeId || makeActive || isFirst) {
    state.activeId = entry.id;
  }
  saveState(state);
  return entry;
}

function removeAccount(idOrEmail, { deleteToken = true } = {}) {
  const key = String(idOrEmail || "").trim().toLowerCase();
  const state = loadState();
  const idx = state.accounts.findIndex(
    (a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key
  );
  if (idx === -1) return false;
  const [removed] = state.accounts.splice(idx, 1);
  if (deleteToken && removed.tokenFile) {
    gmailLib.disconnect("creator", removed.tokenFile);
  }
  if (state.activeId === removed.id) {
    state.activeId = state.accounts[0] ? state.accounts[0].id : "";
  }
  saveState(state);
  return true;
}

function setActiveAccount(idOrEmail) {
  const key = String(idOrEmail || "").trim().toLowerCase();
  const state = loadState();
  const acc = state.accounts.find(
    (a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key
  );
  if (!acc) return null;
  if (acc.status === "disabled") acc.status = "active";
  state.activeId = acc.id;
  saveState(state);
  return acc;
}

function setAutoSwitch(enabled) {
  const state = loadState();
  state.autoSwitch = Boolean(enabled);
  saveState(state);
  return state.autoSwitch;
}

function isAutoSwitch() {
  return loadState().autoSwitch !== false;
}

function setRotatePerAccount(enabled) {
  const state = loadState();
  state.rotatePerAccount = Boolean(enabled);
  saveState(state);
  return state.rotatePerAccount;
}

function isRotatePerAccount() {
  return loadState().rotatePerAccount !== false;
}

/**
 * Rotate to the least-recently-used (LRU) healthy connected Gmail after an
 * account finishes so load spreads evenly across the pool and avoids Meta's
 * per-account "slow down" rate limit (Help 177066345680802).
 */
function rotateAfterAccount(currentIdOrEmail, { excludeIds = [], now = Date.now() } = {}) {
  const state = loadState();
  const curKey = String(currentIdOrEmail || "").trim().toLowerCase();
  const excl = new Set((excludeIds || []).map((x) => String(x || "").toLowerCase()));
  if (curKey) excl.add(curKey);
  const candidates = state.accounts.filter((a) => {
    if (a.status === "disabled") return false;
    if (excl.has(a.id.toLowerCase()) || excl.has(a.email.toLowerCase())) return false;
    if (isCoolingDown(a, now)) return false;
    return true;
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const connA = gmailLib.isConnected("creator", a.tokenFile) ? 1 : 0;
    const connB = gmailLib.isConnected("creator", b.tokenFile) ? 1 : 0;
    if (connB !== connA) return connB - connA;
    const tA = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
    const tB = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
    return tA - tB;
  });
  const next = candidates[0];
  state.activeId = next.id;
  saveState(state);
  return next;
}

function getAccount(idOrEmail) {
  const key = String(idOrEmail || "").trim().toLowerCase();
  if (!key) return null;
  return loadState().accounts.find(
    (a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key
  ) || null;
}

function getActiveAccount() {
  const state = loadState();
  if (!state.accounts.length) return null;
  return state.accounts.find((a) => a.id === state.activeId) || state.accounts[0];
}

function isCoolingDown(acc, now = Date.now()) {
  return Number(acc.cooldownUntil || 0) > now;
}

function markSuccess(idOrEmail) {
  const state = loadState();
  const key = String(idOrEmail || "").trim().toLowerCase();
  const acc = state.accounts.find(
    (a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key
  );
  if (!acc) return null;
  acc.consecutiveErrors = 0;
  acc.cooldownUntil = 0;
  acc.lastError = "";
  acc.status = "active";
  acc.usedCount = Number(acc.usedCount || 0) + 1;
  acc.lastUsedAt = new Date().toISOString();
  saveState(state);
  return acc;
}

function markCooldown(idOrEmail, cooldownMs = DEFAULT_COOLDOWN_MS, reason = "") {
  const state = loadState();
  const key = String(idOrEmail || "").trim().toLowerCase();
  const acc = state.accounts.find(
    (a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key
  );
  if (!acc) return null;
  acc.consecutiveErrors = Number(acc.consecutiveErrors || 0) + 1;
  acc.cooldownUntil = Date.now() + Math.max(0, Number(cooldownMs) || 0);
  acc.lastError = String(reason || "Rate-limit / OTP error").slice(0, 200);
  acc.status = cooldownMs > 0 ? "cooldown" : "error";
  saveState(state);
  return acc;
}

function resetCooldowns(idOrEmail = "") {
  const state = loadState();
  const key = String(idOrEmail || "").trim().toLowerCase();
  let reset = 0;
  for (const acc of state.accounts) {
    if (!key || acc.id.toLowerCase() === key || acc.email.toLowerCase() === key) {
      if (acc.cooldownUntil > 0 || acc.consecutiveErrors > 0 || acc.status === "cooldown" || acc.status === "error") {
        acc.cooldownUntil = 0;
        acc.consecutiveErrors = 0;
        acc.lastError = "";
        if (acc.status !== "disabled") acc.status = "active";
        reset++;
      }
    }
  }
  saveState(state);
  return reset;
}

/**
 * Picks the best available main Gmail account for the next signup:
 *   1. Active account if not disabled & not on cooldown (and not excluded).
 *   2. Any other connected, non-disabled, non-cooldown account (LRU first).
 *   3. Any non-disabled, non-cooldown account (even if manual OTP).
 * Returns null if all accounts are disabled or on cooldown.
 */
function nextAvailableAccount({ excludeIds = [], now = Date.now(), requireConnected = false } = {}) {
  const state = loadState();
  const excluded = new Set((excludeIds || []).map((x) => String(x || "").toLowerCase()));
  const candidates = state.accounts.filter((a) => {
    if (a.status === "disabled") return false;
    if (excluded.has(a.id.toLowerCase()) || excluded.has(a.email.toLowerCase())) return false;
    if (isCoolingDown(a, now)) return false;
    if (requireConnected && !gmailLib.isConnected("creator", a.tokenFile)) return false;
    return true;
  });
  if (!candidates.length) return null;

  const active = candidates.find((a) => a.id === state.activeId);
  if (active && (!requireConnected || gmailLib.isConnected("creator", active.tokenFile))) {
    return active;
  }

  candidates.sort((a, b) => {
    const connA = gmailLib.isConnected("creator", a.tokenFile) ? 1 : 0;
    const connB = gmailLib.isConnected("creator", b.tokenFile) ? 1 : 0;
    if (connB !== connA) return connB - connA;
    const tA = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
    const tB = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
    return tA - tB;
  });
  return candidates[0];
}

function getSummary(now = Date.now()) {
  const state = loadState();
  const items = state.accounts.map((a) => {
    const connected = gmailLib.isConnected("creator", a.tokenFile);
    const cooldownLeftSec = Math.max(0, Math.ceil((Number(a.cooldownUntil || 0) - now) / 1000));
    const effectiveStatus = a.status === "disabled"
      ? "disabled"
      : cooldownLeftSec > 0
        ? "cooldown"
        : connected
          ? "ready"
          : "needs_oauth";
    return {
      ...a,
      connected,
      cooldownLeftSec,
      effectiveStatus,
      isActive: a.id === state.activeId,
    };
  });
  return {
    activeId: state.activeId,
    autoSwitch: state.autoSwitch !== false,
    rotatePerAccount: state.rotatePerAccount !== false,
    total: items.length,
    connectedCount: items.filter((i) => i.connected).length,
    readyCount: items.filter((i) => i.effectiveStatus === "ready").length,
    cooldownCount: items.filter((i) => i.effectiveStatus === "cooldown").length,
    items,
  };
}

function clearPool() {
  const state = readRaw();
  for (const acc of state.accounts) {
    if (acc.tokenFile && acc.tokenFile !== "gmail-creator-token.json") {
      gmailLib.disconnect("creator", acc.tokenFile);
    }
  }
  writeRaw({ activeId: "", autoSwitch: true, rotatePerAccount: true, accounts: [] });
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  safeId,
  tokenFileFor,
  loadState,
  addAccount,
  removeAccount,
  setActiveAccount,
  setAutoSwitch,
  isAutoSwitch,
  setRotatePerAccount,
  isRotatePerAccount,
  rotateAfterAccount,getAccount,
  getActiveAccount,
  isCoolingDown,
  markSuccess,
  markCooldown,
  resetCooldowns,
  nextAvailableAccount,
  getSummary,
  clearPool,
};
