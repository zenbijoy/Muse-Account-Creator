/**
 * invitepool.js — Persistent smart referral/invite code pool.
 * ============================================================
 * Zero hardcoded referral limits:
 *   - Codes default to `maxUses: null, remaining: null` ("auto" mode).
 *   - When Muse's live Invite modal is opened (during creation or harvest),
 *     `updateCodeStats()` records the exact live remaining/max referrals.
 *   - When Muse rejects a code as exhausted/limit-reached/expired/invalid,
 *     `markCodeExhausted()` retires it immediately and rotation switches to
 *     the next active code in the same session.
 *   - Optional explicit `maxUses` is still supported whenever a user sets it.
 *
 * Stored atomically in `data/invite-pool.json` (override with
 * CREATOR_INVITE_POOL_FILE for unit tests).
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");
const POOL_FILE = process.env.CREATOR_INVITE_POOL_FILE || path.join(DATA_DIR, "invite-pool.json");

function poolFilePath(override) {
  return override || process.env.CREATOR_INVITE_POOL_FILE || POOL_FILE;
}

function loadPool(override) {
  const file = poolFilePath(override);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function savePool(items, override) {
  const file = poolFilePath(override);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function normalizeCode(code) {
  return String(code || "").trim().toUpperCase();
}

function parseOptionalInt(val) {
  if (val === undefined || val === null || val === "" || String(val).toLowerCase() === "auto") return null;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(1000, n) : null;
}

function remainingFor(entry) {
  if (!entry) return null;
  if (entry.status === "exhausted") return 0;
  if (typeof entry.remaining === "number" && Number.isFinite(entry.remaining)) {
    return Math.max(0, entry.remaining);
  }
  if (typeof entry.maxUses === "number" && Number.isFinite(entry.maxUses)) {
    return Math.max(0, entry.maxUses - Number(entry.used || 0));
  }
  return null; // auto / unknown — usable until Muse reports limit
}

function isUsable(entry) {
  if (!entry || entry.status === "exhausted") return false;
  const rem = remainingFor(entry);
  return rem === null || rem > 0;
}

function addCode({ code, inviteLink = "", maxUses = null, remaining = null, used = 0, priority = 10, sourceEmail = "", note = "" } = {}, override) {
  const clean = normalizeCode(code);
  if (!clean) throw new Error("Invite code is required.");
  const max = parseOptionalInt(maxUses);
  const hasExplicitRem = remaining !== undefined && remaining !== null && remaining !== "";
  const rem = hasExplicitRem ? Math.max(0, parseInt(remaining, 10) || 0) : (max !== null ? Math.max(0, max - (parseInt(used, 10) || 0)) : null);
  const usedN = Math.max(0, parseInt(used, 10) || 0);
  const prio = Number.isFinite(Number(priority)) ? Number(priority) : 10;

  const items = loadPool(override);
  const existing = items.find((it) => normalizeCode(it.code) === clean);
  if (existing) {
    if (inviteLink) existing.inviteLink = String(inviteLink).trim();
    if (max !== null) existing.maxUses = max;
    if (hasExplicitRem) existing.remaining = rem;
    else if (max !== null && existing.status !== "exhausted") existing.remaining = Math.max(0, max - Number(existing.used || 0));
    if (used > 0) existing.used = usedN;
    existing.priority = prio;
    if (sourceEmail) existing.sourceEmail = String(sourceEmail).trim();
    if (note) existing.note = String(note).trim();
    // Never silently resurrect an exhausted code unless explicit positive capacity was given
    const explicitlyRefilled = (hasExplicitRem && rem > 0) || (max !== null && max > Number(existing.used || 0));
    if (existing.status === "exhausted" && !explicitlyRefilled) {
      existing.status = "exhausted";
    } else {
      existing.status = remainingFor(existing) === 0 ? "exhausted" : "active";
    }
    savePool(items, override);
    return existing;
  }

  const entry = {
    code: clean,
    inviteLink: String(inviteLink || "").trim(),
    maxUses: max,
    remaining: rem,
    used: usedN,
    priority: prio,
    sourceEmail: String(sourceEmail || "").trim(),
    note: String(note || "").trim(),
    status: rem === 0 ? "exhausted" : "active",
    addedAt: new Date().toISOString(),
  };
  items.push(entry);
  savePool(items, override);
  return entry;
}

/**
 * Update a code's live referral counts detected directly from Muse's Invite modal.
 */
function updateCodeStats(code, { remaining, maxUses, used, exhausted } = {}, override) {
  const clean = normalizeCode(code);
  if (!clean) return null;
  const items = loadPool(override);
  const entry = items.find((it) => normalizeCode(it.code) === clean);
  if (!entry) return null;

  if (typeof maxUses === "number" && Number.isFinite(maxUses) && maxUses > 0) {
    entry.maxUses = maxUses;
  }
  if (typeof used === "number" && Number.isFinite(used) && used >= 0) {
    entry.used = used;
  }
  if (typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0) {
    entry.remaining = remaining;
    if (entry.maxUses === null && typeof used === "number") {
      entry.maxUses = used + remaining;
    }
  }
  if (exhausted || remainingFor(entry) === 0) {
    entry.remaining = 0;
    entry.status = "exhausted";
  } else {
    entry.status = "active";
  }
  entry.detectedAt = new Date().toISOString();
  savePool(items, override);
  return entry;
}

function nextAvailableCode(overrideOrExclude, maybeExclude) {
  let override;
  let exclude = null;
  if (typeof overrideOrExclude === "string") {
    override = overrideOrExclude;
    exclude = maybeExclude || null;
  } else {
    exclude = overrideOrExclude || null;
  }
  const exclSet = exclude instanceof Set
    ? new Set([...exclude].map(normalizeCode))
    : new Set((Array.isArray(exclude) ? exclude : []).map(normalizeCode));

  const items = loadPool(override);
  const active = items
    .filter((it) => isUsable(it) && !exclSet.has(normalizeCode(it.code)))
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0) || String(a.addedAt || "").localeCompare(String(b.addedAt || "")));
  return active[0] || null;
}

function markCodeUsed(code, override) {
  const clean = normalizeCode(code);
  if (!clean) return null;
  const items = loadPool(override);
  const entry = items.find((it) => normalizeCode(it.code) === clean);
  if (!entry) return null;

  entry.used = Number(entry.used || 0) + 1;
  if (typeof entry.remaining === "number" && Number.isFinite(entry.remaining)) {
    entry.remaining = Math.max(0, entry.remaining - 1);
  } else if (typeof entry.maxUses === "number" && Number.isFinite(entry.maxUses)) {
    entry.remaining = Math.max(0, entry.maxUses - entry.used);
  }
  if (remainingFor(entry) === 0) {
    entry.status = "exhausted";
  }
  entry.lastUsedAt = new Date().toISOString();
  savePool(items, override);
  return entry;
}

function markCodeExhausted(code, reason = "limit reached", override) {
  const clean = normalizeCode(code);
  if (!clean) return null;
  const items = loadPool(override);
  const entry = items.find((it) => normalizeCode(it.code) === clean);
  if (!entry) return null;
  entry.status = "exhausted";
  entry.remaining = 0;
  if (typeof entry.maxUses === "number" && Number.isFinite(entry.maxUses)) {
    entry.used = entry.maxUses;
  }
  entry.note = entry.note ? `${entry.note} (${reason})` : reason;
  savePool(items, override);
  return entry;
}

function removeCode(code, override) {
  const clean = normalizeCode(code);
  const items = loadPool(override);
  const next = items.filter((it) => normalizeCode(it.code) !== clean);
  if (next.length === items.length) return false;
  savePool(next, override);
  return true;
}

function getSummary(override) {
  const items = loadPool(override)
    .map((it) => ({ ...it, computedRemaining: remainingFor(it) }))
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0) || String(a.addedAt || "").localeCompare(String(b.addedAt || "")));
  const active = items.filter(isUsable);
  const totalRemainingUses = active.reduce((sum, it) => sum + (it.computedRemaining === null ? 0 : it.computedRemaining), 0);
  const autoCount = active.filter((it) => it.computedRemaining === null).length;
  return {
    total: items.length,
    activeCount: active.length,
    autoCount,
    totalRemainingUses,
    nextCode: active[0] ? active[0].code : "",
    nextRemaining: active[0] ? active[0].computedRemaining : 0,
    items,
  };
}

function clearPool({ keepActive = false } = {}, override) {
  const items = loadPool(override);
  const next = keepActive ? items.filter(isUsable) : [];
  const removed = items.length - next.length;
  savePool(next, override);
  return { removed, remaining: next.length };
}

module.exports = {
  POOL_FILE,
  loadPool,
  savePool,
  addCode,
  updateCodeStats,
  remainingFor,
  isUsable,
  nextAvailableCode,
  markCodeUsed,
  markCodeExhausted,
  removeCode,
  clearPool,
  getSummary,
};
