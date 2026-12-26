/**
 * teach.js — Guided Live Browser Recorder + Auto-OTP Co-Pilot ("Teach Mode").
 * =========================================================================
 * Opens a visible Chromium window so the user performs the ENTIRE first
 * account creation manually while this module:
 *   1. Records every click, input, select, submit, and navigation across
 *      all tabs into `data/teach/latest-steps.json` (gitignored).
 *   2. Saves compact milestone screenshots into `data/teach/`.
 *   3. Automatically detects 6-digit OTP verification prompts (Gmail
 *      signup OTP and AtomicMail email-change OTP) and fills them in —
 *      while STRICTLY skipping "Redeem a code" / invite-code modals.
 *
 * SECURITY: Passwords, card numbers, CVC, expiry, tokens, and 6-digit OTP
 * values are NEVER written to disk or logged.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const gmailLib = require("./gmail");
const gmailPoolLib = require("./gmailpool");
const atomicMailLib = require("./atomicmail");
const otpLib = require("./otp");
const logger = require("./logger");
const { VpnController, parseCountryList, readLocations } = require("./vpn");

const DEFAULT_TEACH_DIR = path.join(__dirname, "..", "data", "teach");
const MAX_STEPS = 300;
const MAX_SHOTS = 35;

function teachDirPath() {
  return process.env.CREATOR_TEACH_DIR || DEFAULT_TEACH_DIR;
}

function luhnValid(digits) {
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
  return sum % 10 === 0;
}

/**
 * Pure helper: mask sensitive form values before recording or logging.
 */
function redactTeachValue(meta = {}, rawValue = "") {
  const val = String(rawValue ?? "");
  if (!val) return "";
  const type = String(meta.type || "").toLowerCase();
  const ac = String(meta.autocomplete || "").toLowerCase();
  const hay = [meta.name, meta.placeholder, meta.ariaLabel, meta.id, meta.label].join(" ").toLowerCase();
  if (type === "password" || ac.startsWith("cc-") || ac === "current-password" || ac === "new-password" || ac === "one-time-code") {
    return "[REDACTED]";
  }
  if (/\b(?:card\s*number|cardnumber|ccnum|cvc|cvv|csc|security\s*code|expir|mm\s*\/\s*yy|password|passcode|otp|verification\s*code|confirmation\s*code|secret|token)\b/i.test(hay)) {
    return "[REDACTED]";
  }
  const digitsOnly = val.replace(/[\s-]/g, "");
  if (/^\d{13,19}$/.test(digitsOnly) && luhnValid(digitsOnly)) {
    return "[REDACTED_CARD]";
  }
  if (/^\d{6}$/.test(val.trim()) && /code|otp|verify|confirm/i.test(hay)) {
    return "[REDACTED_OTP]";
  }
  return logger.redactSecrets(val).slice(0, 120);
}

/**
 * Pure helper: strip sensitive query params while preserving route & safe flags.
 */
function sanitizeTeachUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    const keep = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (["activation_view", "step", "locale"].includes(k)) keep.set(k, v);
    }
    const qs = keep.toString();
    return u.origin + u.pathname + (qs ? "?" + qs : "");
  } catch {
    return String(rawUrl || "").replace(/[?#].*$/, "");
  }
}

/**
 * Pure helper: decide whether the currently visible OTP prompt expects the
 * signup Gmail inbox ("creator") or the target AtomicMail inbox ("atomicmail").
 */
function chooseOtpSource({ url = "", text = "", targetEmail = "", signupGmail = "" } = {}) {
  const u = String(url || "").toLowerCase();
  const t = String(text || "").toLowerCase();
  const target = String(targetEmail || "").trim().toLowerCase();
  const signup = String(signupGmail || "").trim().toLowerCase();

  if (u.includes("accountscenter.meta.com") || u.includes("contact_points")) {
    return target.endsWith("@atomicmail.io") ? "atomicmail" : "otp";
  }
  if (target && t.includes(target)) {
    return target.endsWith("@atomicmail.io") ? "atomicmail" : "otp";
  }
  if (/add email|confirm your email|email address/i.test(t) && target.endsWith("@atomicmail.io") && (!signup || !t.includes(signup))) {
    return "atomicmail";
  }
  return "creator";
}

/**
 * Pure helper: true when text clearly belongs to an Invite / Redeem code
 * modal (NOT a 6-digit email OTP prompt) so Auto-OTP never overwrites it.
 */
function isInviteRedeemText(text = "") {
  return /redeem a code|friend['’]?s code|invite code|1 billion muse tokens|redeem invite/i.test(String(text || ""));
}

/**
 * Probe one Playwright page for a visible EMPTY 6-digit OTP input.
 * Returns { kind: "single"|"boxes", el/els, sourceHint, heading } or null.
 */
async function detectEmptyOtpInput(page) {
  try {
    const info = await page.evaluate(() => {
      const dlgs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter((d) => {
        const r = d.getBoundingClientRect ? d.getBoundingClientRect() : { width: 0, height: 0 };
        return r.width > 0 && r.height > 0;
      });
      const scope = dlgs.length ? dlgs[dlgs.length - 1] : document.body;
      const text = ((scope && scope.innerText) || "").replace(/\s+/g, " ").trim();
      const url = location.href || "";
      const isOtpContext = /enter (?:the )?(?:6[- ]digit )?code|confirmation code|verification code|we sent a code|check your email|enter code/i.test(text);
      const isRedeemModal = /redeem a code|friend['’]?s code|invite code|1 billion muse tokens|redeem invite/i.test(text);
      const isCardContext = /card number|cvc|cvv|security code|use a credit card|confirm your age/i.test(text);
      if (isRedeemModal || isCardContext) return { found: false, reason: isRedeemModal ? "redeem_modal" : "card_form", text: text.slice(0, 400), url };

      const visibleInputs = [...(scope || document).querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="password"])')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled;
        });

      const oneChar = visibleInputs.filter((el) => String(el.getAttribute("maxlength") || "") === "1");
      if (oneChar.length === 6 && isOtpContext) {
        const allEmpty = oneChar.every((el) => !String(el.value || "").trim());
        if (allEmpty) return { found: true, kind: "boxes", count: 6, text: text.slice(0, 600), url };
        return { found: false, reason: "already_filled", text: text.slice(0, 400), url };
      }

      const single = visibleInputs.find((el) => {
        const ac = String(el.getAttribute("autocomplete") || "").toLowerCase();
        const hay = [el.name, el.placeholder, el.getAttribute("aria-label"), el.id].join(" ").toLowerCase();
        return ac === "one-time-code" || /\b(?:otp|code|confirmation|verification)\b/.test(hay);
      });
      if (single && (isOtpContext || String(single.getAttribute("autocomplete") || "").toLowerCase() === "one-time-code")) {
        if (!String(single.value || "").trim()) {
          return { found: true, kind: "single", text: text.slice(0, 600), url };
        }
        return { found: false, reason: "already_filled", text: text.slice(0, 400), url };
      }

      return { found: false, reason: "no_otp_field", text: text.slice(0, 300), url };
    });
    return info;
  } catch {
    return { found: false, reason: "eval_error", text: "", url: "" };
  }
}

/**
 * Fill a 6-digit OTP into the currently visible OTP box(es) inside `page`.
 * NEVER logs the code digits.
 */
async function fillOtpOnPage(page, code, kindHint = "") {
  const clean = String(code || "").trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const dialog = page.locator('[role="dialog"], [aria-modal="true"]').last();
  const hasDlg = await dialog.count().catch(() => 0);
  const scope = hasDlg > 0 ? dialog : page;

  if (kindHint === "boxes" || kindHint === "") {
    const boxes = scope.locator('input[maxlength="1"]');
    const n = await boxes.count().catch(() => 0);
    if (n >= 6) {
      for (let i = 0; i < 6; i++) {
        await boxes.nth(i).fill(clean[i], { timeout: 2500 });
      }
      return true;
    }
  }
  const single = scope.locator(
    'input[autocomplete="one-time-code"], input[placeholder*="code" i], input[name*="code" i], input[aria-label*="code" i], input[placeholder*="otp" i]'
  ).first();
  if (await single.isVisible({ timeout: 1000 }).catch(() => false)) {
    await single.fill(clean, { timeout: 2500 });
    return true;
  }
  return false;
}

const RECORDER_INIT_SCRIPT = () => {
  if (window.__museTeachInstalled) return;
  window.__museTeachInstalled = true;

  const isSensitive = (el) => {
    if (!el) return false;
    const type = String(el.type || "").toLowerCase();
    const ac = String(el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
    const hay = [
      el.name, el.id, el.placeholder,
      el.getAttribute && el.getAttribute("aria-label"),
    ].join(" ").toLowerCase();
    if (type === "password" || ac.startsWith("cc-") || ac === "one-time-code") return true;
    return /\b(card|cvc|cvv|csc|security|expir|password|passcode|otp|verification code|confirmation code)\b/i.test(hay);
  };

  const describe = (el) => {
    if (!el || el.nodeType !== 1) return {};
    const tag = (el.tagName || "").toLowerCase();
    const target = el.closest ? (el.closest('button, a, [role="button"], [role="option"], [role="menuitem"], input, select, textarea') || el) : el;
    const isSelect = (target.tagName || tag || "").toLowerCase() === "select";
    const selLabel = isSelect && target.options && target.selectedIndex >= 0
      ? String((target.options[target.selectedIndex] && target.options[target.selectedIndex].text) || "").trim()
      : "";
    const txt = isSelect
      ? selLabel
      : (target.innerText || target.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const val = (target.value !== undefined) ? String(target.value) : "";
    return {
      tag: (target.tagName || tag || "").toLowerCase(),
      type: String(target.type || ""),
      role: String((target.getAttribute && target.getAttribute("role")) || ""),
      name: String(target.name || ""),
      id: String(target.id || ""),
      placeholder: String(target.placeholder || ""),
      ariaLabel: String((target.getAttribute && target.getAttribute("aria-label")) || ""),
      autocomplete: String((target.getAttribute && target.getAttribute("autocomplete")) || ""),
      maxlength: String((target.getAttribute && target.getAttribute("maxlength")) || ""),
      text: isSensitive(target) ? "[REDACTED]" : txt,
      value: isSensitive(target) ? "[REDACTED]" : val.slice(0, 120),
      inDialog: Boolean(target.closest && target.closest('[role="dialog"], [aria-modal="true"]')),
      url: location.href,
      title: document.title || "",
    };
  };

  const emit = (kind, el) => {
    try {
      if (typeof window.__museTeachEvent === "function") {
        window.__museTeachEvent({ kind, ...describe(el), ts: new Date().toISOString() });
      }
    } catch { /* ignore */ }
  };

  document.addEventListener("click", (e) => emit("click", e.target), true);
  document.addEventListener("change", (e) => emit("change", e.target), true);
  document.addEventListener("submit", (e) => emit("submit", e.target), true);
};

class TeachSession {
  constructor({ onLog } = {}) {
    this.onLog = onLog || (() => {});
    this.active = false;
    this.stopping = false;
    this.steps = [];
    this.shots = 0;
    this.startedAt = null;
    this.signupGmail = "";
    this.signupAccountId = "";
    this.targetEmail = "";
    this.vpnLocation = "";
    this.lastOtpStatus = "";
    this.lastError = "";
    this.outputFile = "";
    this._browser = null;
    this._context = null;
    this._vpn = null;
    this._vpnLocations = [];
    this._failedVpnIds = new Set();
    this._startedVpn = false;
    this._otpTimer = null;
    this._otpBusy = false;
    this._lastPromptKey = "";
    this._lastSubmitTs = Date.now();
    this._lastUrls = new WeakMap();
    this._seenPages = new WeakSet();
  }

  _log(msg) {
    const clean = logger.redactSecrets("[TEACH] " + String(msg));
    this.onLog(clean);
  }

  getStatus() {
    return {
      active: this.active,
      startedAt: this.startedAt,
      signupGmail: this.signupGmail,
      targetEmail: this.targetEmail,
      vpnLocation: this.vpnLocation,
      stepCount: this.steps.length,
      shotCount: this.shots,
      lastOtpStatus: this.lastOtpStatus,
      lastError: this.lastError,
      outputFile: this.outputFile,
      recentSteps: this.steps.slice(-12),
    };
  }

  _persist() {
    try {
      const dir = teachDirPath();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "latest-steps.json");
      this.outputFile = file;
      const payload = {
        startedAt: this.startedAt,
        updatedAt: new Date().toISOString(),
        signupGmail: this.signupGmail,
        targetEmail: this.targetEmail,
        vpnLocation: this.vpnLocation,
        stepCount: this.steps.length,
        shotCount: this.shots,
        steps: this.steps,
      };
      fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } catch { /* ignore */ }
  }

  async _captureShot(page, label) {
    if (!page || this.shots >= MAX_SHOTS) return "";
    try {
      const dir = teachDirPath();
      fs.mkdirSync(dir, { recursive: true });
      this.shots++;
      const safe = String(label || "step").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
      const name = `step-${String(this.shots).padStart(2, "0")}-${safe}.png`;
      await page.screenshot({ path: path.join(dir, name), fullPage: false, timeout: 5000 });
      return name;
    } catch {
      return "";
    }
  }

  _recordStep(ev, screenshot = "") {
    if (this.steps.length >= MAX_STEPS) return;
    const step = {
      n: this.steps.length + 1,
      ts: ev.ts || new Date().toISOString(),
      kind: String(ev.kind || "event"),
      url: sanitizeTeachUrl(ev.url || ""),
      title: String(ev.title || "").slice(0, 80),
      tag: String(ev.tag || ""),
      type: String(ev.type || ""),
      role: String(ev.role || ""),
      name: String(ev.name || ""),
      id: String(ev.id || ""),
      placeholder: String(ev.placeholder || ""),
      ariaLabel: String(ev.ariaLabel || ""),
      maxlength: String(ev.maxlength || ""),
      inDialog: Boolean(ev.inDialog),
      text: redactTeachValue(ev, ev.text || ""),
      value: redactTeachValue(ev, ev.value || ""),
      screenshot: screenshot || "",
    };
    this.steps.push(step);
    this._persist();
  }

  async _attachPage(page) {
    if (!page || this._seenPages.has(page)) return;
    this._seenPages.add(page);
    try {
      await page.exposeFunction("__museTeachEvent", async (ev) => {
        if (!this.active) return;
        const kind = String(ev && ev.kind || "");
        const txt = String(ev && ev.text || "");
        if (kind === "submit" || (kind === "click" && /continue|next|confirm|send|add email|verify/i.test(txt))) {
          this._lastSubmitTs = Date.now();
          // Reset prompt guard slightly later so a fresh OTP screen triggers auto-fill
          this._lastPromptKey = "";
        }
        let shot = "";
        if (
          kind === "click" &&
          /confirm|continue|use a credit card|invite|scratch to reveal|settings|add email|remove|delete|next/i.test(txt)
        ) {
          shot = await this._captureShot(page, txt.slice(0, 18) || "click");
        }
        this._recordStep(ev, shot);
      });
    } catch { /* already exposed on page */ }

    page.on("framenavigated", async (frame) => {
      if (!this.active || frame !== page.mainFrame()) return;
      const cur = sanitizeTeachUrl(frame.url());
      if (this._lastUrls.get(page) === cur) return;
      this._lastUrls.set(page, cur);
      const shot = await this._captureShot(page, "nav");
      this._recordStep({ kind: "navigate", url: cur, title: await page.title().catch(() => "") }, shot);
    });

    page.on("close", () => {
      if (this.active && this._context && this._context.pages().length === 0) {
        this._log("Browser closed by user — saving recorded steps …");
        void this.stop();
      }
    });
  }

  async triggerOtpNow({ source = "auto", targetPage = null } = {}) {
    if (!this.active || !this._context) throw new Error("Teach Mode is not running.");
    if (this._otpBusy) return { ok: false, message: "Already fetching an OTP — wait a moment." };
    this._otpBusy = true;
    try {
      const pages = this._context.pages();
      let page = targetPage || pages[pages.length - 1];
      let probe = null;
      if (page) probe = await detectEmptyOtpInput(page);
      if (!probe || !probe.found) {
        for (const p of pages) {
          const pr = await detectEmptyOtpInput(p);
          if (pr && pr.found) { page = p; probe = pr; break; }
        }
      }
      if (!page) return { ok: false, message: "No open browser tab." };

      const curUrl = page.url();
      const pageText = (probe && probe.text) || "";
      const chosen = source === "auto"
        ? chooseOtpSource({ url: curUrl, text: pageText, targetEmail: this.targetEmail, signupGmail: this.signupGmail })
        : source;

      const afterDate = new Date(Math.min(this._lastSubmitTs - 5000, Date.now() - 15000));
      let found = null;
      if (chosen === "atomicmail") {
        this.lastOtpStatus = "Fetching OTP from AtomicMail (" + this.targetEmail + ") …";
        this._log(this.lastOtpStatus);
        found = await atomicMailLib.fetchOtp({
          targetAddress: this.targetEmail,
          timeoutMs: 90000,
          isStopped: () => this.stopping || !this.active,
          log: (m) => this._log(m),
        });
      } else {
        const acc = this.signupAccountId ? gmailPoolLib.getAccount(this.signupAccountId) : gmailPoolLib.getActiveAccount();
        const tokenFile = acc ? acc.tokenFile : "gmail-creator-token.json";
        const addr = (acc && acc.email) || this.signupGmail;
        this.lastOtpStatus = "Fetching OTP from Gmail (" + addr + ") …";
        this._log(this.lastOtpStatus);
        found = await otpLib.waitForOtp(
          (a) => gmailLib.findLatestOtp({
            which: "creator",
            address: addr,
            after: a,
            tokenFile,
            onLog: (m) => this._log(m),
          }),
          afterDate,
          {
            onLog: (m) => this._log(m),
            isStopped: () => this.stopping || !this.active,
            pollEveryMs: 1500,
            maxMs: 90000,
          }
        );
      }

      if (!found || !found.code) {
        this.lastOtpStatus = "No fresh OTP arrived yet.";
        return { ok: false, message: this.lastOtpStatus };
      }
      const filled = await fillOtpOnPage(page, found.code, (probe && probe.kind) || "");
      if (filled) {
        this.lastOtpStatus = "Auto-filled 6-digit OTP from " + (chosen === "atomicmail" ? "AtomicMail" : "Gmail") + "!";
        this._log(this.lastOtpStatus + " (digits never logged)");
        const shot = await this._captureShot(page, "otp-filled");
        this._recordStep({
          kind: "auto_otp_filled",
          url: curUrl,
          text: chosen === "atomicmail" ? "atomicmail" : "gmail",
          value: "[REDACTED_OTP]",
        }, shot);
        return { ok: true, source: chosen, filled: true };
      }
      this.lastOtpStatus = "OTP arrived, but no empty OTP input was found on the active tab.";
      this._log(this.lastOtpStatus);
      return { ok: false, source: chosen, filled: false, message: this.lastOtpStatus };
    } catch (err) {
      this.lastOtpStatus = "OTP error: " + err.message;
      this._log(this.lastOtpStatus);
      return { ok: false, message: err.message };
    } finally {
      this._otpBusy = false;
    }
  }

  _startOtpWatcher() {
    if (this._otpTimer) clearInterval(this._otpTimer);
    this._otpTimer = setInterval(async () => {
      if (!this.active || this.stopping || this._otpBusy || !this._context) return;
      try {
        const pages = this._context.pages();
        for (const p of pages) {
          const probe = await detectEmptyOtpInput(p);
          if (probe && probe.found) {
            const key = sanitizeTeachUrl(probe.url) + "|" + (probe.kind || "");
            if (key === this._lastPromptKey) continue;
            this._lastPromptKey = key;
            this._log("OTP prompt detected (" + probe.kind + ") — auto-fetching fresh code …");
            await this.triggerOtpNow({ source: "auto", targetPage: p });
            break;
          }
        }
      } catch { /* ignore transient navigation errors */ }
    }, 1500);
  }

  async _connectNextVpn({ ovpnDir, countries } = {}) {
    const user = process.env.SURFSHARK_USER || process.env.OPENVPN_USER || "";
    const pass = process.env.SURFSHARK_PASS || process.env.OPENVPN_PASS || "";
    if (!user || !pass) {
      throw new Error("VPN login is missing — set SURFSHARK_USER / SURFSHARK_PASS (or OPENVPN_USER / OPENVPN_PASS) in Settings.");
    }
    const dir = ovpnDir || this._ovpnDir;
    const cList = countries || this._countries || parseCountryList(process.env.VPN_COUNTRIES);
    this._ovpnDir = dir;
    this._countries = cList;
    if (!this._vpn) {
      const opts = { ovpnDir: dir, user, pass, onLog: (m) => this._log(m) };
      if (process.env.OPENVPN_BIN) opts.bin = process.env.OPENVPN_BIN;
      this._vpn = new VpnController(opts);
    }
    if (!this._vpnLocations.length) {
      this._vpnLocations = readLocations(dir, cList);
    }
    const candidates = this._vpnLocations.filter((l) => l && l.id && !this._failedVpnIds.has(l.id));
    if (!candidates.length) {
      this._failedVpnIds.clear();
      candidates.push(...this._vpnLocations);
    }
    if (!candidates.length) {
      throw new Error("No .ovpn files found in " + dir + " for " + cList.join(", ").toUpperCase() + ".");
    }
    let lastErr = null;
    for (const loc of candidates) {
      this._log("Connecting VPN (" + (loc.label || loc.id) + " / " + loc.id + ") …");
      try {
        await this._vpn.disconnect().catch(() => {});
        await this._vpn.connect(loc);
        this._startedVpn = true;
        this.vpnLocation = loc.id;
        this._log("VPN connected (" + loc.id + ") ✓");
        return loc;
      } catch (vpnErr) {
        lastErr = vpnErr;
        this._failedVpnIds.add(loc.id);
        this._log("VPN " + loc.id + " failed: " + vpnErr.message + " — trying next location …");
      }
    }
    throw new Error("Could not connect to any VPN location" + (lastErr ? ": " + lastErr.message : "."));
  }

  async rotateVpn() {
    if (!this.active) throw new Error("Teach Mode is not running.");
    if (this.vpnLocation) this._failedVpnIds.add(this.vpnLocation);
    const loc = await this._connectNextVpn();
    return { ok: true, vpnLocation: loc.id };
  }

  async start({ signupGmail = "", targetEmail = "", useVpn = true, ovpnDir = "", countries = null } = {}) {
    if (this.active) throw new Error("Teach Mode is already running.");
    const acc = signupGmail
      ? gmailPoolLib.getAccount(signupGmail) || { id: "", email: signupGmail, tokenFile: "gmail-creator-token.json" }
      : gmailPoolLib.getActiveAccount();
    this.signupGmail = (acc && acc.email) || String(signupGmail || process.env.CREATOR_GMAIL || "").trim();
    this.signupAccountId = (acc && acc.id) || "";
    this.targetEmail = String(targetEmail || "").trim();
    this.steps = [];
    this.shots = 0;
    this.startedAt = new Date().toISOString();
    this.lastError = "";
    this.lastOtpStatus = "Waiting for OTP screen …";
    this._lastPromptKey = "";
    this._lastSubmitTs = Date.now();
    this.stopping = false;
    this.active = true;
    this._startedVpn = false;
    this._vpnLocations = [];
    this._failedVpnIds = new Set();
    this.vpnLocation = "";

    try {
      if (useVpn && ovpnDir) {
        await this._connectNextVpn({ ovpnDir, countries });
      }

      const { chromium } = require("playwright");
      const launchOpts = { headless: false };
      if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      }
      this._browser = await chromium.launch(launchOpts);
      this._context = await this._browser.newContext({ viewport: { width: 1280, height: 800 } });
      await this._context.addInitScript(RECORDER_INIT_SCRIPT);
      this._context.on("page", (p) => void this._attachPage(p));

      const page = await this._context.newPage();
      await this._attachPage(page);
      const startUrl = (process.env.MUSE_BASE_URL || "https://muse.ai").replace(/\/$/, "");
      this._log("Teach Mode ready! Create 1 account manually in the browser — OTPs will auto-fill.");
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      const shot = await this._captureShot(page, "start");
      this._recordStep({ kind: "start", url: page.url(), title: await page.title().catch(() => "") }, shot);
      this._startOtpWatcher();
      return this.getStatus();
    } catch (err) {
      this.lastError = err.message;
      this.active = false;
      if (this._browser) { await this._browser.close().catch(() => {}); this._browser = null; }
      if (this._startedVpn && this._vpn) { await this._vpn.disconnect().catch(() => {}); this._startedVpn = false; }
      throw err;
    }
  }

  async stop() {
    if (this.stopping) return this.getStatus();
    this.stopping = true;
    this.active = false;
    if (this._otpTimer) { clearInterval(this._otpTimer); this._otpTimer = null; }
    this._persist();
    if (this._browser) {
      await this._browser.close().catch(() => {});
      this._browser = null;
      this._context = null;
    }
    if (this._startedVpn && this._vpn) {
      await this._vpn.disconnect().catch(() => {});
      this._startedVpn = false;
      this._vpn = null;
    }
    this._log("Stopped — saved " + this.steps.length + " steps & " + this.shots + " screenshots to " + this.outputFile);
    this.stopping = false;
    return this.getStatus();
  }
}

function buildTeachVpnOptions({ ovpnDir, env = process.env, onLog } = {}) {
  const opts = {
    ovpnDir,
    user: env.SURFSHARK_USER || env.OPENVPN_USER || "",
    pass: env.SURFSHARK_PASS || env.OPENVPN_PASS || "",
    onLog: onLog || (() => {}),
  };
  if (env.OPENVPN_BIN) opts.bin = env.OPENVPN_BIN;
  return opts;
}

module.exports = {
  TeachSession,
  buildTeachVpnOptions,
  teachDirPath,
  redactTeachValue,
  sanitizeTeachUrl,
  chooseOtpSource,
  isInviteRedeemText,
  detectEmptyOtpInput,
  fillOtpOnPage,
};
