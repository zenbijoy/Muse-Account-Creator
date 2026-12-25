/**
 * logger.js — Persistent redacted logging + failure debug snapshots.
 * ==================================================================
 * Writes every run log line to disk (`data/logs/latest.log`) so logs
 * survive crashes and restarts, and saves compact DOM + screenshot
 * snapshots to `data/logs/debug/` whenever a critical automation step
 * fails — making the exact root cause obvious directly from the logs.
 *
 * Security rules:
 *   - NEVER writes OTP digits, passwords, tokens, or card numbers.
 *   - Never records input `.value`s in DOM dumps.
 *   - Auto-prunes debug snapshots to keep disk usage small.
 *   - All I/O is best-effort and never crashes the automation run.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_LOG_DIR = path.join(__dirname, "..", "data", "logs");
const MAX_DEBUG_FILES = 80; // holds full step timelines for accounts 1–2 + failure snapshots
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB rotation cap

function logFilePath() {
  return process.env.CREATOR_LOG_FILE || path.join(DEFAULT_LOG_DIR, "latest.log");
}

function debugDirPath() {
  return process.env.CREATOR_DEBUG_DIR || path.join(path.dirname(logFilePath()), "debug");
}

function isLuhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum > 0 && sum % 10 === 0;
}

function isRunningInTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  return Array.isArray(process.argv) && process.argv.some((a) => /\.test\.js$/i.test(String(a)));
}

/**
 * Redact sensitive strings before writing to disk or debug JSON.
 */
function redactSecrets(input) {
  let s = String(input ?? "");
  // Key-value secrets (tokens, passwords, client secrets, card fields)
  s = s.replace(/((?:refresh_token|access_token|auth_token|client_secret|password|pass|cvc|cvv|cardnumber|card_number)["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, "$1[REDACTED]");
  // Bearer / Google tokens
  s = s.replace(/\b(ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9._-]+)\b/g, "[REDACTED_TOKEN]");
  // Potential card numbers (13-19 digits, Luhn-checked so checkpoint IDs & timestamps stay readable)
  s = s.replace(/\b(?:\d[ -]?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && isLuhnValid(digits)) {
      return "[REDACTED_CARD]";
    }
    return match;
  });
  // 6-digit codes immediately near OTP/code words
  s = s.replace(/((?:otp|confirmation\s+code|verification\s+code|security\s+code|login\s+code)\D{0,20})\b\d{6}\b/gi, "$1[REDACTED_CODE]");
  return s;
}

function safeTag(tag) {
  return String(tag || "step")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "step";
}

function pruneDebugDir(dir) {
  try {
    const entries = fs.readdirSync(dir)
      .filter((n) => /\.(json|png)$/i.test(n))
      .map((n) => {
        const full = path.join(dir, n);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(MAX_DEBUG_FILES)) {
      try { fs.unlinkSync(old.full); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** Append one redacted timestamped line to latest.log (rotates above 5 MB). */
function writeLog(msg, { ts = new Date().toISOString() } = {}) {
  try {
    // Skip disk writes during unit tests unless CREATOR_LOG_FILE is explicitly set
    if (!process.env.CREATOR_LOG_FILE && isRunningInTest()) return;
    const file = logFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_LOG_BYTES) {
        const prev = file.replace(/\.log$/i, ".prev.log");
        try { fs.renameSync(file, prev); } catch { /* ignore */ }
      }
    } catch { /* file does not exist yet */ }
    const line = `[${ts}] ${redactSecrets(msg)}\n`;
    fs.appendFileSync(file, line, "utf8");
  } catch { /* never break runtime on log I/O failure */ }
}

/**
 * Read the last `tailLines` lines of the persistent log file.
 */
function readLatestLog(tailLines = 500) {
  try {
    const file = logFilePath();
    if (!fs.existsSync(file)) return "";
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    const n = Math.max(1, Math.min(5000, parseInt(tailLines, 10) || 500));
    return lines.slice(-n).join("\n");
  } catch {
    return "";
  }
}

/**
 * Save a compact DOM diagnostic JSON (+ viewport PNG screenshot when supported)
 * to `data/logs/debug/`. NEVER captures input values or unredacted secrets.
 */
async function saveDebugArtifact({ page, step = "error", reason = "", meta = {}, onLog } = {}) {
  // Do not write debug snapshots during unit tests unless explicitly opted in
  if (!process.env.CREATOR_DEBUG_DIR && !process.env.CREATOR_LOG_FILE && isRunningInTest()) {
    return null;
  }
  if (!page || typeof page.evaluate !== "function") return null;
  const dir = debugDirPath();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const baseName = `${stamp}-${safeTag(step)}`;
    const jsonPath = path.join(dir, baseName + ".json");
    const pngPath = path.join(dir, baseName + ".png");

    let dom = null;
    try {
      dom = await page.evaluate(() => {
        const describeEl = (el) => {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0, x: 0, y: 0 };
          return {
            tag: (el.tagName || "").toLowerCase(),
            type: el.getAttribute("type") || "",
            role: el.getAttribute("role") || "",
            name: el.getAttribute("name") || "",
            placeholder: el.getAttribute("placeholder") || "",
            ariaLabel: el.getAttribute("aria-label") || "",
            ariaDisabled: el.getAttribute("aria-disabled") || "",
            className: String(el.className || "").slice(0, 80),
            text: (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80),
            visible: r.width > 0 && r.height > 0,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          };
        };
        const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')];
        const visibleDialogs = dialogs.filter((d) => {
          const r = d.getBoundingClientRect ? d.getBoundingClientRect() : { width: 0, height: 0 };
          return r.width > 0 && r.height > 0;
        });
        const scope = visibleDialogs.length ? visibleDialogs[visibleDialogs.length - 1] : document;
        const buttons = [...scope.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="link"]')].slice(0, 25).map(describeEl);
        const inputs = [...scope.querySelectorAll("input, textarea, select")].slice(0, 20).map(describeEl);
        const canvases = [...scope.querySelectorAll('canvas, [class*="scratch" i], [data-testid*="scratch" i], [aria-label*="scratch" i]')].slice(0, 12).map(describeEl);
        const links = [...scope.querySelectorAll("a[href]")].slice(0, 15).map((a) => ({
          href: String(a.getAttribute("href") || "").slice(0, 140),
          text: (a.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
        }));
        const scopeText = ((scope === document ? document.body?.innerText : scope.innerText) || "").replace(/\s+/g, " ").trim().slice(0, 1200);
        return {
          url: location.href,
          title: document.title,
          dialogCount: dialogs.length,
          visibleDialogCount: visibleDialogs.length,
          buttons,
          inputs,
          canvases,
          links,
          scopeText,
        };
      });
    } catch (e) {
      dom = { evaluateError: String(e && e.message || e) };
    }

    if (dom && dom.scopeText) dom.scopeText = redactSecrets(dom.scopeText);
    const payload = {
      t: new Date().toISOString(),
      step: String(step || ""),
      reason: redactSecrets(reason),
      meta: JSON.parse(redactSecrets(JSON.stringify(meta || {}))),
      dom,
    };
    fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + "\n", "utf8");

    let savedPng = false;
    if (typeof page.screenshot === "function") {
      try {
        await page.screenshot({ path: pngPath, fullPage: false, timeout: 4000 });
        savedPng = true;
      } catch { /* ignore screenshot failures */ }
    }

    pruneDebugDir(dir);
    const msg = `[DEBUG] Snapshot saved for ${step}: ${baseName}.json${savedPng ? " + " + baseName + ".png" : ""}`;
    if (typeof onLog === "function") onLog(msg);
    else writeLog(msg);
    return { json: baseName + ".json", png: savedPng ? baseName + ".png" : "", dir };
  } catch {
    return null;
  }
}

function listDebugArtifacts() {
  try {
    const dir = debugDirPath();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((n) => /\.(json|png)$/i.test(n))
      .map((n) => {
        const st = fs.statSync(path.join(dir, n));
        return { name: n, size: st.size, mtime: st.mtime.toISOString(), type: n.endsWith(".png") ? "png" : "json" };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  } catch {
    return [];
  }
}

module.exports = {
  DEFAULT_LOG_DIR,
  logFilePath,
  debugDirPath,
  redactSecrets,
  writeLog,
  readLatestLog,
  saveDebugArtifact,
  listDebugArtifacts,
};
