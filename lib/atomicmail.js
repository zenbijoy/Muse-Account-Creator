/**
 * atomicmail.js — Fast persistent-session OTP reader for AtomicMail.
 * =================================================================
 * AtomicMail (atomicmail.io) is end-to-end encrypted in the browser, so
 * it has no public unauthenticated REST API or IMAP. To get fast (<1s)
 * OTP retrieval without re-logging in on every account, this module
 * keeps a persistent Playwright browser context in
 * `data/atomicmail-profile`.
 *
 * Key reliability fixes:
 *   - Scans BOTH main page text AND any sandboxed message iframes
 *     (`page.frames()`), since decrypted HTML mail bodies may render
 *     inside an iframe.
 *   - Uses `baselineCodes` + `_seenCodes` to accept any fresh 6-digit
 *     Meta confirmation code immediately (never blocks just because
 *     AtomicMail truncates `to <dot-variant>` in the list preview).
 *   - Automatically clicks the newest Meta / confirmation-code message
 *     row, refreshes the inbox periodically if still waiting, and logs
 *     clear diagnostics (never logging the OTP digits themselves!).
 */
"use strict";

const path = require("path");

const PROFILE_DIR = path.join(__dirname, "..", "data", "atomicmail-profile");
const ATOMICMAIL_URL = "https://atomicmail.io/app";
const DEFAULT_POLL_MS = 500;

let _context = null;
let _page = null;
const _seenCodes = new Set();

function resetSeenCodes() {
  _seenCodes.clear();
}

function isConnected() {
  return Boolean(_context && _page && !_page.isClosed());
}

function getStatus() {
  if (!isConnected()) return { connected: false, loggedIn: false, url: "" };
  const url = (() => {
    try { return _page.url() || ""; } catch { return ""; }
  })();
  const loggedIn =
    /atomicmail\.io\/app\/mailbox/i.test(url) ||
    (/atomicmail\.io\/app/i.test(url) && !/login|signin|auth|signup/i.test(url));
  return { connected: true, loggedIn, url };
}

/**
 * Opens (or focuses) the persistent AtomicMail browser window so the
 * user can log in once. Keeps the session in `data/atomicmail-profile`.
 */
async function openSession({ headless = false } = {}) {
  if (isConnected()) {
    if (!headless) {
      try { await _page.bringToFront(); } catch {}
    }
    return { context: _context, page: _page };
  }

  const { chromium } = require("playwright");
  _context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    viewport: { width: 1100, height: 760 },
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const pages = _context.pages();
  _page = pages.length > 0 ? pages[0] : await _context.newPage();

  if (!_page.url().includes("atomicmail.io")) {
    await _page.goto(ATOMICMAIL_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  }

  _context.on("close", () => {
    _context = null;
    _page = null;
  });

  return { context: _context, page: _page };
}

async function closeSession() {
  if (_context) {
    try { await _context.close(); } catch {}
    _context = null;
    _page = null;
  }
}

/**
 * Extract a 6-digit Meta/Muse confirmation code from visible page text.
 * Pure helper — also unit-testable.
 */
function extractAllCodesFromBody(bodyText) {
  const text = String(bodyText || "");
  const patterns = [
    /confirmation\s+code[\s:#\r\n]*\b(\d{6})\b/gi,
    /enter\s+the\s+following[\s\S]{0,120}?\b(\d{6})\b/gi,
    /verification\s+code[\s:#\r\n]*\b(\d{6})\b/gi,
    /security\s+code[\s:#\r\n]*\b(\d{6})\b/gi,
    /\b(\d{6})\b[\s\S]{0,40}?(?:is\s+your|confirmation|verification)\s+code/gi,
    /meta\s+account[\s\S]{0,180}?\b(\d{6})\b/gi,
  ];
  const found = [];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!found.includes(m[1])) found.push(m[1]);
    }
  }
  return found;
}

function extractCodeFromBody(bodyText) {
  const all = extractAllCodesFromBody(bodyText);
  return all.length ? all[0] : null;
}

/**
 * Pick the best fresh code from visible text, preferring a code whose
 * surrounding context mentions `targetAddress`.
 */
function pickFreshCode(bodyText, baselineSet, targetAddress) {
  const text = String(bodyText || "");
  const all = extractAllCodesFromBody(text).filter((c) => !baselineSet.has(c));
  if (!all.length) return { code: null, matchedTarget: false };
  const targetLower = String(targetAddress || "").trim().toLowerCase();
  if (targetLower && text.toLowerCase().includes(targetLower)) {
    const tl = text.toLowerCase();
    for (const c of all) {
      const idx = text.indexOf(c);
      if (idx === -1) continue;
      const win = tl.slice(Math.max(0, idx - 350), Math.min(tl.length, idx + 350));
      if (win.includes(targetLower)) return { code: c, matchedTarget: true };
    }
    return { code: all[0], matchedTarget: true };
  }
  return { code: all[0], matchedTarget: false };
}

/**
 * Collect visible text from the main page, every nested Shadow DOM
 * (`el.shadowRoot` — AtomicMail renders decrypted email bodies inside a
 * Shadow DOM `.reader-content-body`!), and every iframe inside it.
 */
async function readAllFrameText(page) {
  const parts = [];
  const frames = typeof page.frames === "function" ? page.frames() : [page];
  for (const frame of frames) {
    try {
      const t = await frame.evaluate(() => {
        const chunks = [];
        if (document.body && document.body.innerText) {
          chunks.push(document.body.innerText);
        }
        function walkShadow(root, depth) {
          if (!root || depth > 8) return;
          const els = root.querySelectorAll ? root.querySelectorAll("*") : [];
          for (const el of els) {
            if (el.shadowRoot) {
              const raw = (el.shadowRoot.innerHTML || "")
                .replace(/<style[\s\S]*?<\/style>/gi, " ")
                .replace(/<script[\s\S]*?<\/script>/gi, " ")
                .replace(/<[^>]+>/g, " ")
                .replace(/&nbsp;/gi, " ")
                .replace(/\s+/g, " ")
                .trim();
              if (raw) chunks.push(raw);
              walkShadow(el.shadowRoot, depth + 1);
            }
          }
        }
        walkShadow(document, 0);
        return chunks.join("\n");
      }).catch(() => "");
      if (t) parts.push(t);
    } catch { /* ignore detached frames */ }
  }
  return { text: parts.join("\n"), frameCount: frames.length };
}

/**
 * Polls the open AtomicMail inbox every 500ms for a fresh 6-digit Meta
 * confirmation code. Returns `{ code, dateMs, from, subject }`.
 */
async function fetchOtp({
  targetAddress = "",
  timeoutMs = 120000,
  pollMs = DEFAULT_POLL_MS,
  isStopped = () => false,
  log = () => {},
} = {}) {
  if (!isConnected()) {
    await openSession({ headless: false });
  }

  // Remember EVERY code already displayed so we never return a stale OTP.
  const baselineCodes = new Set(_seenCodes);
  let seededCount = 0;
  try {
    const init = await readAllFrameText(_page);
    for (const existing of extractAllCodesFromBody(init.text)) {
      if (!baselineCodes.has(existing)) seededCount++;
      baselineCodes.add(existing);
    }
  } catch {}
  if (seededCount > 0 || _seenCodes.size > 0) {
    log(`[OTP:ATOMIC] Baseline ignores ${baselineCodes.size} existing/seen code(s).`);
  }

  const targetLower = String(targetAddress || "").trim().toLowerCase();
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let lastClickAt = 0;
  let lastDiagAt = Date.now();
  let lastInboxAt = Date.now();
  let lastReloadAt = Date.now();
  let warnedLogin = false;

  // If AtomicMail is currently inside an old message thread, navigate back to
  // the mailbox list immediately so the newest incoming OTP sits at the top.
  try {
    const startUrl = _page.url() || "";
    if (/\/message\//i.test(startUrl)) {
      await _page.locator('button:has-text("Inbox"), a:has-text("Inbox"), text=/^Inbox$/i').first().click({ timeout: 800 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch {}

  log(`AtomicMail: waiting for OTP${targetAddress ? ` for ${targetAddress}` : ""} (500ms poll)…`);

  while (Date.now() < deadline) {
    if (isStopped()) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      throw err;
    }
    attempts++;

    try {
      const url = (() => {
        try { return _page.url() || ""; } catch { return ""; }
      })();
      if (/login|signin|auth|signup/i.test(url) && !warnedLogin) {
        warnedLogin = true;
        log("WARNING: AtomicMail appears logged out — please sign in inside the AtomicMail window!");
      }

      const { text, frameCount } = await readAllFrameText(_page);
      if (text) {
        const { code, matchedTarget } = pickFreshCode(text, baselineCodes, targetLower);
        if (code) {
          _seenCodes.add(code);
          log("AtomicMail: OTP found!" + (matchedTarget ? " (target address matched)" : ""));
          return {
            code,
            dateMs: Date.now(),
            from: "notification@email.meta.com",
            subject: "Meta confirmation code (AtomicMail)",
          };
        }
      }

      const inThread = /\/message\//i.test(url);

      // If we are viewing a message thread that only has a baseline/stale code,
      // bounce back to Inbox every 2.5s so the new arriving email can be clicked!
      if (inThread && Date.now() - lastInboxAt >= 2500) {
        lastInboxAt = Date.now();
        await _page.locator('button:has-text("Inbox"), a:has-text("Inbox"), text=/^Inbox$/i').first().click({ timeout: 500 }).catch(() => {});
      } else if (!inThread && Date.now() - lastClickAt >= 1200) {
        lastClickAt = Date.now();
        // Click the FIRST/TOP message row mentioning Meta or confirmation code
        const selectors = [
          'text=/Your confirmation code for Meta/i',
          'text=/confirmation code/i',
          'text=/notification@email\\.meta\\.com/i',
          'text=/\\bMeta\\b/',
        ];
        let clicked = false;
        for (const sel of selectors) {
          try {
            const loc = _page.locator(sel).first();
            if (await loc.isVisible({ timeout: 150 }).catch(() => false)) {
              await loc.click({ timeout: 500 }).catch(() => {});
              clicked = true;
              break;
            }
          } catch { /* try next */ }
        }
        if (!clicked && Date.now() - lastInboxAt >= 4000) {
          lastInboxAt = Date.now();
          await _page.locator('button:has-text("Inbox"), a:has-text("Inbox"), text=/^Inbox$/i').first().click({ timeout: 500 }).catch(() => {});
        }
      }

      // Hard reload the mailbox every 15s if still waiting (forces E2EE sync)
      if (Date.now() - lastReloadAt >= 15000) {
        lastReloadAt = Date.now();
        await _page.reload({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      }

      // Helpful diagnostic line every 15s (never prints OTP digits!)
      if (Date.now() - lastDiagAt >= 15000) {
        lastDiagAt = Date.now();
        const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
        let seenOnPage = 0;
        try {
          const check = await readAllFrameText(_page);
          seenOnPage = extractAllCodesFromBody(check.text).length;
        } catch {}
        log(`[OTP:ATOMIC] still waiting (${left}s left, frames=${frameCount}, inThread=${inThread}, baselineSeen=${seenOnPage}, url=${url.slice(0, 60)})`);
      }
    } catch {
      // Ignore transient DOM transitions while polling
    }

    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }

  throw new Error("AtomicMail OTP timeout after " + Math.round(timeoutMs / 1000) + "s.");
}

module.exports = {
  PROFILE_DIR,
  ATOMICMAIL_URL,
  DEFAULT_POLL_MS,
  isConnected,
  getStatus,
  openSession,
  closeSession,
  extractCodeFromBody,
  extractAllCodesFromBody,
  pickFreshCode,
  resetSeenCodes,
  readAllFrameText,
  fetchOtp,
};
