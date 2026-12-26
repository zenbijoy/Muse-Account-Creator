/**
 * server.js — local control webpage for the account creator.
 * ===========================================================
 * Runs ONLY on this laptop (127.0.0.1, default port 8787). No login:
 * localhost is the barrier, like the HM B1NS panel's local mode.
 * Open http://127.0.0.1:8787 in the browser, press Start, watch the
 * log. Stop ends the run.
 *
 * The batch reads its mails from email.txt in this folder (one mail
 * per line — the TARGET muse-mails). Every account is created with
 * the SAME plain creation Gmail (CREATOR_GMAIL —
 * your-creation@gmail.com; signup with a variant of it does not
 * work), then Settings is opened after the chat loads, so the mail
 * can be changed to the next muse-mail from email.txt (Hanzla does
 * the change himself for now — he will dictate the steps later).
 * Signup OTPs are read through the creator Gmail connect on the
 * webpage; the OTP inbox (your-otp-inbox@gmail.com, where the
 * muse-mails forward) stays connected for the mail-change steps.
 *
 * API:
 *   GET  /                        — the control page
 *   GET  /api/status              — run state + log + Gmail/VPN/email.txt status
 *   POST /api/start { countries[], gapMinSec, gapMaxSec, headed } — start a batch (202)
 *   POST /api/stop                — stop the run
 *   POST /api/otp { code }        — type a code by hand (manual fallback)
 *   GET  /api/results             — data/results.json rows
 *   GET  /api/auth/gmail?which=creator|otp — start Gmail OAuth (creation Gmail / OTP inbox)
 *   GET  /api/auth/gmail/callback — Google redirects back here
 *
 * Nothing here talks to the panel or Firestore — the creator writes
 * only data/results.json, for import into the panel later.
 *
 * Run:  node server.js
 */
require("./env");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { Runner, CREATE_GAP_MIN_MS, CREATE_GAP_MAX_MS } = require("./lib/runner");
const gmailLib = require("./lib/gmail");
const gmailPoolLib = require("./lib/gmailpool");
const atomicMailLib = require("./lib/atomicmail");
const invitePoolLib = require("./lib/invitepool");
const harvesterLib = require("./lib/harvester");
const teachLib = require("./lib/teach");
const resultsLib = require("./lib/results");
const emailListLib = require("./lib/emaillist");
const cardStore = require("./lib/cardstore");
const logger = require("./lib/logger");
const { parseCountryList, readLocations, detectOpenVpnBin } = require("./lib/vpn");

const PORT = parseInt(process.env.CREATOR_PORT || "8787", 10);
const HOST = process.env.CREATOR_HOST || "127.0.0.1";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 64 * 1024;
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024; // 10 MB for multi-file .ovpn / large email.txt uploads

const runner = new Runner();
const teach = new teachLib.TeachSession({ onLog: (m) => runner.log(m) });

const GMAIL_CALLBACK_PATH = "/api/auth/gmail/callback";
const GMAIL_STATE_TTL_MS = 10 * 60 * 1000;
const gmailAuthStates = new Map(); // token -> expiry timestamp (ms)

function redirectUri(req) {
  const configured = String(process.env.GOOGLE_REDIRECT_URI || "").trim();
  if (configured) return configured;
  return `http://${req.headers.host}${GMAIL_CALLBACK_PATH}`;
}

function isRunningInTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  return Array.isArray(process.argv) && process.argv.some((a) => /\.test\.js$/i.test(String(a)));
}

function clearEnvKeys(keys) {
  const list = Array.isArray(keys) ? keys.filter((k) => /^[A-Z0-9_]+$/.test(String(k || ""))) : [];
  for (const k of list) {
    process.env[k] = "";
  }
  const envFile = process.env.CREATOR_ENV_FILE;
  if (!envFile && isRunningInTest()) return;
  const envPath = envFile || path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const keySet = new Set(list);
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    const filtered = lines.filter((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
      return !(m && keySet.has(m[1]));
    });
    fs.writeFileSync(
      envPath,
      filtered.filter((l, i, a) => i < a.length - 1 || l !== "").join("\n") + (filtered.length ? "\n" : ""),
      "utf8"
    );
  } catch { /* ignore */ }
}

function minConnectedGmails() {
  const raw = process.env.MIN_CONNECTED_GMAILS;
  if (raw === undefined || raw === "") return 3;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

function isCardRequiredForStart() {
  const raw = String(process.env.REQUIRE_CARD_FOR_START ?? "1").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "no";
}

function newGmailState(accountId = "") {
  const state = crypto.randomBytes(24).toString("hex");
  gmailAuthStates.set(state, { expiry: Date.now() + GMAIL_STATE_TTL_MS, accountId: String(accountId || "") });
  return state;
}

function consumeGmailState(state) {
  const entry = gmailAuthStates.get(String(state || ""));
  if (!entry) return null;
  gmailAuthStates.delete(String(state || ""));
  return entry.expiry > Date.now() ? entry : null;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error("Request body too large");
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  const raw = await readBody(req, maxBytes);
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body.");
    err.status = 400;
    throw err;
  }
}

const VALID_RESULT_STATUSES = new Set([
  "created",
  "sold",
  "used",
  "failed",
  "stopped",
  "already_logged_in",
  "created_needs_email_change",
  "created_needs_removal",
]);

const MAX_GAP_SEC = 3600; // 1h — a longer gap is never useful

/**
 * Parse one gap field from the batch form (seconds). Returns null
 * when the field was not sent (the caller wants the .env fallback),
 * { seconds } when valid, or { error } when invalid.
 */
function parseGapSec(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0) {
    return { error: "Gap must be a whole number of seconds, 0 or more." };
  }
  return { seconds: Math.min(n, MAX_GAP_SEC) };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/") {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/icon.png") {
      const p = path.join(PUBLIC_DIR, "icon.png");
      if (!fs.existsSync(p)) { sendJson(res, 404, { error: "Not found." }); return; }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
      res.end(fs.readFileSync(p));
      return;
    }

    if (req.method === "GET" && (pathname === "/icon.ico" || pathname === "/favicon.ico")) {
      const p = path.join(PUBLIC_DIR, "icon.ico");
      if (!fs.existsSync(p)) { sendJson(res, 404, { error: "Not found." }); return; }
      res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" });
      res.end(fs.readFileSync(p));
      return;
    }

    if (req.method === "GET" && pathname === "/mascot-work.jpg") {
      const p = path.join(PUBLIC_DIR, "mascot-work.jpg");
      if (!fs.existsSync(p)) { sendJson(res, 404, { error: "Not found." }); return; }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
      res.end(fs.readFileSync(p));
      return;
    }

    if (req.method === "GET" && pathname === "/mascot-lock.png") {
      const p = path.join(PUBLIC_DIR, "mascot-lock.png");
      if (!fs.existsSync(p)) { sendJson(res, 404, { error: "Not found." }); return; }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
      res.end(fs.readFileSync(p));
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      sendJson(res, 200, runner.getStatus());
      return;
    }

    if (req.method === "GET" && pathname === "/api/results") {
      sendJson(res, 200, { results: resultsLib.loadResults() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/start") {
      if (runner.running) {
        sendJson(res, 409, { error: "A run is already going. Stop it first." });
        return;
      }
      const body = await readBody(req);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return;
      }
      // The batch is the email.txt list: every mail in the file, in
      // order. Missing/empty/invalid file = 400, before any browser
      // opens (the runner skips the mails already created, so a
      // re-run only attempts the ones still missing).
      let emails;
      try {
        emails = emailListLib.readEmailList();
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      // VPN countries for this run (US first by default). The list is
      // the countries where Muse is available — see VPN_COUNTRIES.
      const countries = parseCountryList(data && data.countries);
      if (!countries.length) {
        sendJson(res, 400, { error: "Pick at least one VPN country." });
        return;
      }
      const ovpnDir = process.env.OVPN_DIR || path.join(__dirname, "config", "ovpn");
      if (!readLocations(ovpnDir, countries).length) {
        sendJson(res, 400, { error: "No supported .ovpn files found for " + countries.join(", ").toUpperCase() + " — upload Surfshark, ProtonVPN, or VPNBook configs to config/ovpn/ first." });
        return;
      }
      // Gap after each account (seconds, from the form). 0/0 = no gap.
      // A missing field falls back to the .env CREATE_GAP values.
      const gapMin = parseGapSec(data && data.gapMinSec);      const gapMax = parseGapSec(data && data.gapMaxSec);
      if ((gapMin && gapMin.error) || (gapMax && gapMax.error)) {
        sendJson(res, 400, { error: (gapMin && gapMin.error) || (gapMax && gapMax.error) });
        return;
      }
      const gapMinMs = gapMin ? gapMin.seconds * 1000 : CREATE_GAP_MIN_MS;
      const gapMaxMs = gapMax ? gapMax.seconds * 1000 : CREATE_GAP_MAX_MS;
      if (gapMaxMs < gapMinMs) {
        sendJson(res, 400, { error: "The max gap must be at least the min gap." });
        return;
      }
      if (!runner.creatorGmail()) {
        sendJson(res, 400, { error: "CREATOR_GMAIL is not set — set the creation Gmail in .env first." });
        return;
      }
      const minGmails = minConnectedGmails();
      const gmailPoolStart = gmailPoolLib.getSummary();
      if (minGmails > 0 && gmailPoolStart.connectedCount < minGmails) {
        sendJson(res, 400, {
          error: `At least ${minGmails} connected Gmail accounts are required to start (currently ${gmailPoolStart.connectedCount}/${minGmails} connected). Add & connect more Gmails in the Gmail & OTP tab.`,
        });
        return;
      }
      if (isCardRequiredForStart() && !(runner.cardInfo && runner.cardInfo.number)) {
        sendJson(res, 400, {
          error: "Verification card info is required before starting — save your card in the Settings / Card tab first.",
        });
        return;
      }
      runner.start({ emails, countries, gapMinMs, gapMaxMs, headed: data && data.headed === true });
      sendJson(res, 202, { ok: true, started: true, total: emails.length, countries, headed: runner.headed });
      return;
    }

    if (req.method === "POST" && pathname === "/api/stop") {
      const stopped = await runner.stop();
      sendJson(res, 200, { ok: true, stopped });
      return;
    }

    // Type a code by hand when Gmail auto-fetch is not set up.
    if (req.method === "POST" && pathname === "/api/otp") {
      const body = await readBody(req);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return;
      }
      const result = runner.provideManualOtp(data && data.code);
      if (result === "bad-code") {
        sendJson(res, 400, { error: "Enter the 6-digit code." });
        return;
      }
      if (!result) {
        sendJson(res, 409, { error: "No OTP is being waited for right now." });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Start Gmail OAuth — the creation Gmail (which=creator:
    // your-creation@gmail.com, signup OTPs arrive in its own inbox)
    // or the OTP inbox (which=otp: your-otp-inbox@gmail.com, where the
    // muse-mails forward, so email-change OTPs land there).
    if (req.method === "GET" && pathname === "/api/auth/gmail") {
      const which = url.searchParams.get("which") || "otp";
      const accountId = url.searchParams.get("account") || "";
      if (which !== "creator" && which !== "otp") {
        sendJson(res, 400, { error: "which must be creator or otp." });
        return;
      }
      try {
        const targetAcc = which === "creator"
          ? (accountId ? gmailPoolLib.getAccount(accountId) : gmailPoolLib.getActiveAccount())
          : null;
        const auth = gmailLib.authUrl({
          which,
          redirectUri: redirectUri(req),
          state: newGmailState(accountId),
          loginHint: targetAcc ? targetAcc.email : "",
        });
        res.writeHead(302, { Location: auth });
        res.end();
      } catch (err) {
        if (/GOOGLE_OAUTH_CLIENT/i.test(String(err.message || ""))) {
          res.writeHead(302, { Location: "/?gmail=no_oauth" });
          res.end();
        } else {
          sendJson(res, 500, { error: err.message });
        }
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/gmail/upload-secret") {
      const body = await readJson(req, UPLOAD_MAX_BYTES);
      let json = body.json;
      if (typeof json === "string") {
        try { json = JSON.parse(json); } catch {
          sendJson(res, 400, { error: "Invalid JSON file — upload the client_secret_*.json downloaded from Google Cloud." });
          return;
        }
      }
      const cfg = (json && (json.installed || json.web)) || json || {};
      const clientId = String(cfg.client_id || "").replace(/[\r\n]+/g, "").trim();
      const clientSecret = String(cfg.client_secret || "").replace(/[\r\n]+/g, "").trim();
      if (!clientId || !clientSecret) {
        sendJson(res, 400, { error: "Could not find client_id / client_secret inside that JSON file." });
        return;
      }
      const prevClientId = String(process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
      const envPath = path.join(__dirname, ".env");
      let lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8").split(/\r?\n/) : [];
      const updates = {
        GOOGLE_OAUTH_CLIENT_ID: clientId,
        GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
      };
      for (const [k, v] of Object.entries(updates)) {
        process.env[k] = v;
        const idx = lines.findIndex((l) => new RegExp(`^\\s*${k}\\s*=`).test(l));
        const entry = `${k}=${v}`;
        if (idx >= 0) lines[idx] = entry;
        else lines.push(entry);
      }
      fs.writeFileSync(envPath, lines.filter((l, i, a) => i < a.length - 1 || l !== "").join("\n") + "\n", "utf8");
      const selfContainedTokens = gmailPoolLib.getSummary().items.filter((a) => {
        if (!a.connected) return false;
        const tok = gmailLib.loadToken("creator", a.tokenFile);
        return Boolean(tok && tok._clientId && tok._clientSecret);
      });
      const mismatched = gmailPoolLib.getSummary().items.filter((a) => {
        if (!a.connected) return false;
        const tok = gmailLib.loadToken("creator", a.tokenFile);
        if (tok && tok._clientId && tok._clientSecret) return false; // keeps its own OAuth client!
        return !gmailLib.tokenMatchesClient("creator", a.tokenFile);
      });
      const clientChanged = Boolean(prevClientId && prevClientId !== clientId);
      if (clientChanged || mismatched.length) {
        runner.log(
          "[OAUTH] Uploaded client_secret JSON — " +
          (mismatched.length
            ? mismatched.length + " legacy Gmail(s) need one-time reconnect."
            : (selfContainedTokens.length + " already-connected Gmail(s) keep their own credentials safely!"))
        );
      }
      sendJson(res, 200, {
        ok: true,
        clientIdPreview: clientId.slice(0, 18) + "…",
        clientChanged,
        mismatchedTokens: mismatched.map((m) => m.email),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/gmail/disconnect") {
      const which = url.searchParams.get("which") || "creator";
      const accountId = url.searchParams.get("account") || "";
      if (which !== "creator" && which !== "otp") {
        sendJson(res, 400, { error: "which must be creator or otp." });
        return;
      }
      const acc = which === "creator" ? (accountId ? gmailPoolLib.getAccount(accountId) : gmailPoolLib.getActiveAccount()) : null;
      const removed = gmailLib.disconnect(which, acc ? acc.tokenFile : undefined);
      sendJson(res, 200, { ok: true, removed, pool: gmailPoolLib.getSummary() });
      return;
    }

    // Multiple main Gmail accounts pool management
    if (req.method === "GET" && pathname === "/api/gmails") {
      sendJson(res, 200, gmailPoolLib.getSummary());
      return;
    }

    if (req.method === "POST" && pathname === "/api/gmails") {
      const body = await readJson(req);
      try {
        const entry = gmailPoolLib.addAccount({
          email: body.email,
          label: body.label || "",
          makeActive: body.makeActive === true,
        });
        if (entry && gmailPoolLib.getActiveAccount()?.id === entry.id) {
          process.env.CREATOR_GMAIL = entry.email;
        }
        sendJson(res, 200, { ok: true, entry, pool: gmailPoolLib.getSummary() });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/gmails/active") {
      const body = await readJson(req);
      const acc = gmailPoolLib.setActiveAccount(body.id || body.email || "");
      if (!acc) {
        sendJson(res, 404, { error: "Account not found in pool." });
        return;
      }
      process.env.CREATOR_GMAIL = acc.email;
      runner._currentCreatorAccount = null;
      runner.log("Switched active main Gmail to " + acc.email + ".");
      sendJson(res, 200, { ok: true, active: acc, pool: gmailPoolLib.getSummary() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/gmails/autoswitch") {
      const body = await readJson(req);
      const enabled = gmailPoolLib.setAutoSwitch(body.enabled !== false);
      sendJson(res, 200, { ok: true, autoSwitch: enabled, pool: gmailPoolLib.getSummary() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/gmails/rotate") {
      const body = await readJson(req);
      const enabled = gmailPoolLib.setRotatePerAccount(body.enabled !== false);
      sendJson(res, 200, { ok: true, rotatePerAccount: enabled, pool: gmailPoolLib.getSummary() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/gmails/cooldown/reset") {
      const body = await readJson(req);
      const reset = gmailPoolLib.resetCooldowns(body.id || "");
      gmailLib.resetConsumedIds();
      atomicMailLib.resetSeenCodes();
      sendJson(res, 200, { ok: true, reset, pool: gmailPoolLib.getSummary() });
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/gmails") {
      const id = url.searchParams.get("id") || url.searchParams.get("email") || "";
      const removed = gmailPoolLib.removeAccount(id, { deleteToken: true });
      const active = gmailPoolLib.getActiveAccount();
      // Clear CREATOR_GMAIL when the last account is removed so
      // gmailPoolLib.loadState() does not immediately resurrect it.
      process.env.CREATOR_GMAIL = active ? active.email : "";
      runner._currentCreatorAccount = null;
      sendJson(res, 200, { ok: true, removed, pool: gmailPoolLib.getSummary() });
      return;
    }

    // Google redirects back here with ?code=…&state=otp:<token> —
    // exchange the code, save the token for that inbox, go back.
    if (req.method === "GET" && pathname === GMAIL_CALLBACK_PATH) {
      const redirectBack = (result) => {
        res.writeHead(302, { Location: "/?gmail=" + result });
        res.end();
      };
      if (url.searchParams.get("error")) {
        const oauthErr = String(url.searchParams.get("error") || "");
        const oauthDesc = String(url.searchParams.get("error_description") || "");
        runner.log("[OAUTH:ERROR] Google rejected sign-in (" + oauthErr + (oauthDesc ? ": " + oauthDesc : "") + "). Check Test Users in Google Cloud OAuth Consent Screen & re-select the right account.");
        redirectBack("denied");
        return;
      }
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      const sep = state.indexOf(":");
      const which = sep > 0 ? state.slice(0, sep) : "";
      const token = sep > 0 ? state.slice(sep + 1) : "";
      const stateEntry = consumeGmailState(token);
      if (!code || (which !== "creator" && which !== "otp") || !stateEntry) {
        runner.log("[OAUTH:ERROR] Callback state invalid or expired — click Connect again.");
        redirectBack("bad_state");
        return;
      }
      try {
        let tokenFile;
        let targetAcc = null;
        if (which === "creator") {
          targetAcc = stateEntry.accountId
            ? gmailPoolLib.getAccount(stateEntry.accountId)
            : gmailPoolLib.getActiveAccount();
          if (targetAcc && targetAcc.tokenFile) tokenFile = targetAcc.tokenFile;
        }
        await gmailLib.exchangeCode({ redirectUri: redirectUri(req), code, which, tokenFile });
        if (targetAcc && targetAcc.id) {
          gmailPoolLib.resetCooldowns(targetAcc.id);
        }
        runner.log("[OAUTH:OK] Connected " + (targetAcc ? targetAcc.email : which) + " — cooldown cleared and token saved in config/.");
        console.log("Gmail connected for '" + which + "' — token saved in config/ (laptop only).");
        redirectBack("connected_" + which);
      } catch (err) {
        runner.log("[OAUTH:ERROR] Token exchange failed: " + err.message);
        console.error("Gmail connect failed:", err.message);
        redirectBack("failed");
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/atomicmail/connect") {
      await atomicMailLib.openSession({ headless: false });
      sendJson(res, 200, { ok: true, ...atomicMailLib.getStatus() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/atomicmail/disconnect") {
      await atomicMailLib.closeSession();
      sendJson(res, 200, { ok: true, connected: false });
      return;
    }

    if (req.method === "GET" && pathname === "/api/card") {
      sendJson(res, 200, { ok: true, ...cardStore.publicCardMeta(runner.cardInfo) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/card") {
      const body = await readJson(req);
      runner.cardInfo = cardStore.saveCardInfo(body && body.number ? body : null);
      sendJson(res, 200, { ok: true, ...cardStore.publicCardMeta(runner.cardInfo) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/invite") {
      const body = await readJson(req);
      const code = String(body.code || "").trim();
      runner.initialInviteCode = code;
      if (code) {
        invitePoolLib.addCode({
          code,
          maxUses: body.maxUses === undefined || body.maxUses === "" || String(body.maxUses).toLowerCase() === "auto" ? null : parseInt(body.maxUses, 10),
          priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 10,
          sourceEmail: body.sourceEmail || "",
          note: body.note || "Added manually (auto-detect)",
        });
      }
      sendJson(res, 200, { ok: true, initialInviteCode: (invitePoolLib.nextAvailableCode() || {}).code || code, pool: invitePoolLib.getSummary() });
      return;
    }

    if (req.method === "GET" && pathname === "/api/invites") {
      sendJson(res, 200, { ...invitePoolLib.getSummary(), harvesting: harvesterLib.isHarvesting() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/invites") {
      const body = await readJson(req);
      try {
        const parsedMax = body.maxUses === undefined || body.maxUses === "" || String(body.maxUses).toLowerCase() === "auto" ? null : parseInt(body.maxUses, 10);
        const entry = invitePoolLib.addCode({
          code: body.code,
          inviteLink: body.inviteLink || "",
          maxUses: parsedMax,
          used: parseInt(body.used, 10) || 0,
          priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 10,
          sourceEmail: body.sourceEmail || "",
          note: body.note || "",
        });
        const nxt = invitePoolLib.nextAvailableCode();
        if (nxt) runner.initialInviteCode = nxt.code;
        sendJson(res, 200, { ok: true, entry, pool: invitePoolLib.getSummary() });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/invites") {
      const code = url.searchParams.get("code") || "";
      invitePoolLib.removeCode(code);
      const nxt = invitePoolLib.nextAvailableCode();
      runner.initialInviteCode = nxt ? nxt.code : "";
      sendJson(res, 200, { ok: true, pool: invitePoolLib.getSummary() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/invites/exhaust") {
      const body = await readJson(req);
      invitePoolLib.markCodeExhausted(body.code, body.reason || "marked exhausted");
      const nxt = invitePoolLib.nextAvailableCode();
      runner.initialInviteCode = nxt ? nxt.code : "";
      sendJson(res, 200, { ok: true, pool: invitePoolLib.getSummary() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/invites/harvest") {
      const body = await readJson(req);
      if (harvesterLib.isHarvesting()) {
        sendJson(res, 409, { error: "Already harvesting an account — finish or close that window first." });
        return;
      }
      harvesterLib
        .harvestExistingAccount({
          email: String(body.email || "").trim(),
          maxUses: body.maxUses === undefined || body.maxUses === "" || String(body.maxUses).toLowerCase() === "auto" ? null : parseInt(body.maxUses, 10),
          priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : null,
          note: String(body.note || "").trim(),
          onLog: (m) => runner.log(m),
        })
        .then((entry) => {
          const rem = invitePoolLib.remainingFor(entry);
          runner.log("Harvest complete — added " + entry.code + " (" + (rem !== null ? rem + " left" : "auto-detect") + ", priority " + entry.priority + ") to Invite Pool!");
          const nxt = invitePoolLib.nextAvailableCode();
          if (nxt) runner.initialInviteCode = nxt.code;
        })
        .catch((err) => {
          runner.log("Harvest failed: " + err.message);
        });
      sendJson(res, 202, { ok: true, harvesting: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/teach/status") {
      sendJson(res, 200, { ok: true, ...teach.getStatus() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/teach/start") {
      if (runner.running) {
        sendJson(res, 409, { error: "Stop the running batch before starting Teach Mode." });
        return;
      }
      if (teach.active) {
        sendJson(res, 409, { error: "Teach Mode is already running." });
        return;
      }
      const body = await readJson(req);
      let targetEmail = String(body.targetEmail || "").trim();
      if (!targetEmail) {
        try {
          const all = emailListLib.readEmailList();
          const done = new Set(
            resultsLib.loadResults().filter((r) => r.status === "created").map((r) => String(r.domainMail || r.gmail || "").toLowerCase())
          );
          targetEmail = all.find((e) => !done.has(e.toLowerCase())) || "";
        } catch { /* ignore */ }
      }
      // Release any paused/stale runner OpenVPN tunnel before Teach Mode connects
      // so two openvpn.exe processes never fight over the single TAP adapter.
      if (!runner.running) {
        await runner.disconnectVpn().catch(() => {});
      }
      teach
        .start({
          signupGmail: String(body.signupGmail || "").trim(),
          targetEmail,
          useVpn: body.useVpn !== false,
          ovpnDir: runner.ovpnDir(),
          countries: runner.selectedCountries(),
        })
        .catch((err) => runner.log("[TEACH:ERROR] " + err.message));
      sendJson(res, 202, { ok: true, started: true, targetEmail });
      return;
    }

    if (req.method === "POST" && pathname === "/api/teach/vpn/next") {
      try {
        const out = await teach.rotateVpn();
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/teach/otp") {
      const body = await readJson(req);
      const source = ["auto", "creator", "atomicmail"].includes(String(body.source || "")) ? String(body.source) : "auto";
      try {
        const out = await teach.triggerOtpNow({ source });
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/teach/stop") {
      const st = await teach.stop();
      sendJson(res, 200, { ok: true, ...st });
      return;
    }

    if (req.method === "GET" && pathname === "/api/teach/latest") {
      const f = path.join(teachLib.teachDirPath(), "latest-steps.json");
      if (!fs.existsSync(f)) {
        sendJson(res, 404, { error: "No recorded Teach Mode steps yet." });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(fs.readFileSync(f));
      return;
    }

    if (req.method === "POST" && pathname === "/api/pause") {
      sendJson(res, 200, { ok: runner.pause() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/resume") {
      sendJson(res, 200, { ok: runner.resume() });
      return;
    }

    if (req.method === "GET" && pathname === "/api/env") {
      const envPath = path.join(__dirname, ".env");
      const keys = [
        "CREATOR_GMAIL",
        "GOOGLE_OAUTH_CLIENT_ID",
        "GOOGLE_OAUTH_CLIENT_SECRET",
        "SURFSHARK_USER",
        "SURFSHARK_PASS",
        "OPENVPN_USER",
        "OPENVPN_PASS",
        "OPENVPN_BIN",
        "VPN_COUNTRIES",
        "VPN_CONNECT_TIMEOUT_MS",
        "OTP_POLL_MS",
        "OTP_POLL_MAX_MS",
        "CREATOR_HEADED",
      ];
      const values = {};
      for (const k of keys) values[k] = process.env[k] || "";
      if (fs.existsSync(envPath)) {
        const raw = fs.readFileSync(envPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
          if (m && keys.includes(m[1])) {
            values[m[1]] = m[2].replace(/^["']|["']$/g, "");
          }
        }
      }
      sendJson(res, 200, values);
      return;
    }

    if (req.method === "POST" && pathname === "/api/env") {
      const body = await readJson(req);
      const envPath = path.join(__dirname, ".env");
      let lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8").split(/\r?\n/) : [];
      for (const [k, v] of Object.entries(body)) {
        if (!/^[A-Z0-9_]+$/.test(k)) continue;
        // Strip CR/LF so pasted multi-line values can never corrupt .env
        const val = String(v ?? "").replace(/[\r\n]+/g, "").trim();
        process.env[k] = val;
        const idx = lines.findIndex((l) => new RegExp(`^\\s*${k}\\s*=`).test(l));
        const entry = `${k}=${val}`;
        if (idx >= 0) lines[idx] = entry;
        else lines.push(entry);
      }
      fs.writeFileSync(envPath, lines.filter((l, i, a) => i < a.length - 1 || l !== "").join("\n") + "\n", "utf8");
      if (body.CREATOR_GMAIL && String(body.CREATOR_GMAIL).trim()) {
        try { gmailPoolLib.addAccount({ email: String(body.CREATOR_GMAIL).trim(), makeActive: true }); } catch {}
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/emails") {
      const emailPath = emailListLib.EMAIL_LIST_FILE;
      const raw = fs.existsSync(emailPath) ? fs.readFileSync(emailPath, "utf8") : "";
      let parsed = [];
      let error = "";
      if (raw.trim()) {
        try { parsed = emailListLib.parseEmailListText(raw); } catch (e) { error = e.message; }
      }
      const latestByMail = new Map();
      for (const r of resultsLib.loadResults()) {
        const key = String(r.domainMail || r.gmail || "").toLowerCase();
        if (key) latestByMail.set(key, r);
      }
      const items = parsed.map((email) => {
        const row = latestByMail.get(email);
        return {
          email,
          status: row ? row.status : "pending",
          inviteCode: row ? (row.inviteCode || "") : "",
          redeemCodeUsed: row ? (row.redeemCodeUsed || "") : "",
          vpnLocation: row ? (row.vpnLocation || "") : "",
          error: row ? (row.error || "") : "",
        };
      });
      sendJson(res, 200, { raw, total: parsed.length, items, error });
      return;
    }

    if (req.method === "POST" && pathname === "/api/emails") {
      const body = await readJson(req, UPLOAD_MAX_BYTES);
      const text = String(body.text || "");
      let parsed;
      try {
        parsed = emailListLib.parseEmailListText(text);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      fs.writeFileSync(emailListLib.EMAIL_LIST_FILE, parsed.join("\n") + "\n", "utf8");
      sendJson(res, 200, { ok: true, total: parsed.length });
      return;
    }

    if (req.method === "GET" && pathname === "/api/ovpn") {
      const ovpnDir = runner.ovpnDir();
      const files = fs.existsSync(ovpnDir)
        ? fs.readdirSync(ovpnDir).filter((n) => n.toLowerCase().endsWith(".ovpn")).sort()
        : [];
      const locations = readLocations(ovpnDir);
      sendJson(res, 200, { files, locationsCount: locations.length });
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/ovpn") {
      const name = path.basename(String(url.searchParams.get("name") || ""));
      if (!name || !name.toLowerCase().endsWith(".ovpn")) {
        sendJson(res, 400, { error: "Invalid filename." });
        return;
      }
      const target = path.join(runner.ovpnDir(), name);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      sendJson(res, 200, { ok: true, deleted: name });
      return;
    }

    if (req.method === "POST" && pathname === "/api/ovpn/clear") {
      const ovpnDir = runner.ovpnDir();
      let deleted = 0;
      if (fs.existsSync(ovpnDir)) {
        for (const n of fs.readdirSync(ovpnDir)) {
          if (n.toLowerCase().endsWith(".ovpn")) {
            fs.unlinkSync(path.join(ovpnDir, n));
            deleted++;
          }
        }
      }
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    if (req.method === "POST" && pathname === "/api/ovpn/upload") {
      const body = await readJson(req, UPLOAD_MAX_BYTES);
      const files = Array.isArray(body.files) ? body.files : [];
      const ovpnDir = runner.ovpnDir();
      fs.mkdirSync(ovpnDir, { recursive: true });
      let saved = 0;
      const savedNames = [];
      const skippedNames = [];
      for (const f of files) {
        const name = path.basename(String(f.name || "")).replace(/[^a-zA-Z0-9._-]/g, "_");
        if (!name.toLowerCase().endsWith(".ovpn")) {
          if (name) skippedNames.push(name);
          continue;
        }
        fs.writeFileSync(path.join(ovpnDir, name), String(f.content || ""), "utf8");
        savedNames.push(name);
        saved++;
      }
      const locations = readLocations(ovpnDir);
      sendJson(res, 200, { ok: true, saved, savedNames, skippedNames, locationsCount: locations.length });
      return;
    }

    if (req.method === "GET" && pathname === "/api/results.json") {
      const rows = resultsLib.loadResults();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="results.json"',
      });
      res.end(JSON.stringify(rows, null, 2) + "\n");
      return;
    }

    if (req.method === "POST" && pathname === "/api/results/add") {
      const body = await readJson(req);
      const gmail = String(body.gmail || "").trim();
      if (!gmail) {
        sendJson(res, 400, { error: "Account email is required." });
        return;
      }
      const inviteCode = String(body.inviteCode || "").trim().toUpperCase();
      const inviteLink = String(body.inviteLink || "").trim();
      const rawStatus = String(body.status || "created");
      const status = VALID_RESULT_STATUSES.has(rawStatus) ? rawStatus : "created";
      const row = resultsLib.appendResult({
        gmail,
        domainMail: gmail,
        signupGmail: String(body.signupGmail || "").trim(),
        status,
        tag: String(body.tag || "").trim(),
        note: String(body.note || "").trim(),
        inviteCode,
        inviteLink,
        createdAt: body.createdAt || new Date().toISOString(),
        vpnLocation: String(body.vpnLocation || "").trim(),
      });
      if (inviteCode) {
        invitePoolLib.addCode({ code: inviteCode, inviteLink, priority: 10, sourceEmail: gmail, note: row.note || "Added from Accounts Manager" });
      }
      sendJson(res, 200, { ok: true, row });
      return;
    }

    if (req.method === "PATCH" && pathname === "/api/results") {
      const body = await readJson(req);
      const updated = resultsLib.updateResult(
        { gmail: body.gmail, finishedAt: body.finishedAt },
        body.patch || {}
      );
      if (!updated) {
        sendJson(res, 404, { error: "Account not found." });
        return;
      }
      if (body.patch && body.patch.inviteCode) {
        invitePoolLib.addCode({
          code: String(body.patch.inviteCode).trim(),
          inviteLink: String(body.patch.inviteLink || updated.inviteLink || "").trim(),
          priority: 10,
          sourceEmail: updated.gmail,
          note: "Updated from Accounts Manager",
        });
      }
      sendJson(res, 200, { ok: true, row: updated });
      return;
    }

    if (req.method === "POST" && pathname === "/api/results/bulk") {
      const body = await readJson(req);
      const keys = Array.isArray(body.items) ? body.items : [];
      const action = String(body.action || "");
      if (action === "status" && !VALID_RESULT_STATUSES.has(String(body.value || ""))) {
        sendJson(res, 400, { error: "Invalid status value." });
        return;
      }
      const keySet = new Set(keys.map((k) => `${String(k.gmail || "").toLowerCase()}|${String(k.finishedAt || "")}`));
      let rows = resultsLib.loadResults();
      let affected = 0;
      if (action === "delete") {
        const before = rows.length;
        rows = rows.filter((r) => !keySet.has(`${String(r.gmail || "").toLowerCase()}|${String(r.finishedAt || "")}`));
        affected = before - rows.length;
      } else if (action === "status" || action === "tag") {
        for (const r of rows) {
          if (keySet.has(`${String(r.gmail || "").toLowerCase()}|${String(r.finishedAt || "")}`)) {
            r[action] = String(body.value || "");
            affected++;
          }
        }
      }
      resultsLib.saveResults(rows);
      sendJson(res, 200, { ok: true, affected });
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/results") {
      const targetMail = String(url.searchParams.get("gmail") || "").toLowerCase();
      const targetTime = String(url.searchParams.get("finishedAt") || "");
      const rows = resultsLib.loadResults();
      let idx = -1;
      if (targetTime) {
        idx = rows.findIndex((r) => String(r.gmail || "").toLowerCase() === targetMail && r.finishedAt === targetTime);
      } else {
        for (let i = rows.length - 1; i >= 0; i--) {
          if (String(rows[i].gmail || "").toLowerCase() === targetMail) {
            idx = i;
            break;
          }
        }
      }
      if (idx === -1) {
        sendJson(res, 404, { error: "Row not found." });
        return;
      }
      rows.splice(idx, 1);
      resultsLib.saveResults(rows);
      sendJson(res, 200, { ok: true, remaining: rows.length });
      return;
    }

    if (req.method === "GET" && pathname === "/api/readiness") {
      const ovpnDir = runner.ovpnDir();
      const ovpnFiles = fs.existsSync(ovpnDir)
        ? fs.readdirSync(ovpnDir).filter((n) => n.toLowerCase().endsWith(".ovpn"))
        : [];
      const locations = readLocations(ovpnDir);
      const emailStatus = runner.emailListStatus();
      const hasVpnCreds = Boolean(
        (process.env.SURFSHARK_USER && process.env.SURFSHARK_PASS) ||
        (process.env.OPENVPN_USER && process.env.OPENVPN_PASS)
      );
      const hasOAuth = Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET);
      const am = atomicMailLib.getStatus();
      const hasAtomicEmails = (() => {
        try { return emailListLib.readEmailList().some((e) => /@atomicmail\.io$/i.test(e)); } catch { return false; }
      })();
      const creatorGmailOk = Boolean(runner.creatorGmail());
      const gmailPool = gmailPoolLib.getSummary();
      const minGmails = minConnectedGmails();
      const gmailMinOk = gmailPool.connectedCount >= minGmails;
      const cardRequired = isCardRequiredForStart();
      const cardMeta = cardStore.publicCardMeta(runner.cardInfo);
      const checks = [
        { id: "creator_gmail", label: "Creation Gmail set", required: true, ok: creatorGmailOk, detail: runner.creatorGmail() + (gmailPool.total > 1 ? ` (+${gmailPool.total - 1} backup)` : "") || "Set in Settings", tab: "settings" },
        { id: "gmail_min_3", label: `At least ${minGmails} Gmails connected`, required: minGmails > 0, ok: gmailMinOk, detail: hasOAuth ? `${gmailPool.connectedCount}/${minGmails} connected (${gmailPool.readyCount} ready)` : "Upload client_secret_*.json first", tab: "accounts" },
        { id: "card_info", label: "Verification card saved", required: cardRequired, ok: cardMeta.hasCardInfo, detail: cardMeta.hasCardInfo ? `Saved locally (•••• ${cardMeta.last4 || "****"})` : "Add card in Settings / Card", tab: "settings" },
        { id: "vpn_files", label: "VPN .ovpn configs", required: true, ok: locations.length > 0, detail: ovpnFiles.length + " file(s), " + locations.length + " location(s)", tab: "vpn" },
        { id: "vpn_creds", label: "VPN login credentials", required: true, ok: hasVpnCreds, detail: hasVpnCreds ? "Saved" : "Set VPN User/Pass in Settings", tab: "settings" },
        { id: "emails", label: "Target emails queue", required: true, ok: Boolean(emailStatus.available && emailStatus.remaining > 0), detail: emailStatus.available ? (emailStatus.remaining + " remaining / " + emailStatus.total + " total") : emailStatus.error, tab: "emails" },
        { id: "atomicmail", label: "AtomicMail fast OTP", required: hasAtomicEmails, ok: !hasAtomicEmails || (am.connected && am.loggedIn), detail: am.connected ? (am.loggedIn ? "Ready (500ms poll)" : "Window open — finish logging in!") : (hasAtomicEmails ? "Offline — click Open AtomicMail" : "Not needed for current list"), tab: "accounts" },
      ];
      const issues = checks.filter((c) => !c.ok && c.required);
      const warnings = checks.filter((c) => !c.ok && !c.required);
      sendJson(res, 200, {
        allReady: issues.length === 0 && warnings.length === 0,
        canStart: issues.length === 0,
        issues,
        warnings,
        checks,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/emails/generate") {
      const body = await readJson(req, UPLOAD_MAX_BYTES);
      let variants;
      try {
        variants = emailListLib.generateDotVariants(body.baseEmail, body.count);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      const mode = body.mode === "replace" ? "replace" : "append";
      const emailPath = emailListLib.EMAIL_LIST_FILE;
      let combined;
      if (mode === "append" && fs.existsSync(emailPath)) {
        // Preserve the original case of every existing line (do NOT rewrite
        // the file lowercased) and dedupe case-insensitively against it.
        const existingLines = fs.readFileSync(emailPath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
        const seen = new Set(existingLines.map((l) => l.toLowerCase()));
        combined = existingLines.slice();
        for (const v of variants) {
          const key = String(v).toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            combined.push(v);
          }
        }
      } else {
        combined = variants;
      }
      fs.writeFileSync(emailPath, combined.join("\n") + "\n", "utf8");
      sendJson(res, 200, { ok: true, generated: variants.length, total: combined.length });
      return;
    }

    if (req.method === "GET" && pathname === "/api/emails/pending.txt") {
      let pending = [];
      try {
        const all = emailListLib.readEmailList();
        const created = new Set(
          resultsLib.loadResults()
            .filter((r) => r.status === "created")
            .map((r) => String(r.domainMail || r.gmail || "").toLowerCase())
        );
        pending = all.filter((e) => !created.has(e.toLowerCase()));
      } catch { /* empty */ }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": 'attachment; filename="pending-emails.txt"',
      });
      res.end(pending.join("\n") + (pending.length ? "\n" : ""));
      return;
    }

    if (req.method === "POST" && pathname === "/api/results/clear-failed") {
      const out = resultsLib.clearResults({ mode: "failed" });
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (req.method === "POST" && pathname === "/api/results/reset") {
      const body = await readJson(req);
      const mode = ["failed", "non_created", "all"].includes(body.mode) ? body.mode : "failed";
      const out = resultsLib.clearResults({ mode });
      sendJson(res, 200, { ok: true, mode, ...out });
      return;
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      const body = await readJson(req);
      const scope = String(body.scope || "");
      const out = {};
      if (scope === "start_fresh") {
        if (runner.running) {
          sendJson(res, 409, { error: "Stop the running batch before starting from the beginning." });
          return;
        }
        const clearOAuthKeys = body.clearOAuthKeys === true;
        const clearVpnCreds = body.clearVpnCreds === true;
        const clearOvpn = body.clearOvpn === true;
        const clearEmails = body.clearEmails === true;
        const clearInvites = body.clearInvites === true;
        const clearResults = body.clearResults === true;

        gmailPoolLib.clearPool();
        gmailLib.disconnect("creator", "gmail-creator-token.json");
        gmailLib.disconnect("otp");
        runner._currentCreatorAccount = null;

        const envKeysToClear = ["CREATOR_GMAIL"];
        if (clearOAuthKeys) envKeysToClear.push("GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET");
        if (clearVpnCreds) envKeysToClear.push("SURFSHARK_USER", "SURFSHARK_PASS", "OPENVPN_USER", "OPENVPN_PASS");
        clearEnvKeys(envKeysToClear);

        runner.cardInfo = cardStore.saveCardInfo(null);
        gmailLib.resetConsumedIds();
        atomicMailLib.resetSeenCodes();
        runner.failedLocations.clear();
        runner.workingLocation = null;
        runner.logLines = [];

        out.gmailCleared = true;
        out.cardCleared = true;
        out.logCleared = true;
        out.envCleared = envKeysToClear;

        if (clearOvpn) {
          const ovpnDir = runner.ovpnDir();
          let deleted = 0;
          if (fs.existsSync(ovpnDir)) {
            for (const n of fs.readdirSync(ovpnDir)) {
              if (n.toLowerCase().endsWith(".ovpn")) {
                fs.unlinkSync(path.join(ovpnDir, n));
                deleted++;
              }
            }
          }
          out.ovpnDeleted = deleted;
        }
        if (clearEmails) {
          const targetEmailFile = process.env.CREATOR_EMAIL_LIST_FILE || emailListLib.EMAIL_LIST_FILE;
          fs.mkdirSync(path.dirname(targetEmailFile), { recursive: true });
          fs.writeFileSync(targetEmailFile, "", "utf8");
          out.emailsCleared = true;
        }
        if (clearInvites) {
          out.invites = invitePoolLib.clearPool({ keepActive: false });
          runner.initialInviteCode = "";
        }
        if (clearResults) {
          out.results = resultsLib.clearResults({ mode: "all" });
        }
        sendJson(res, 200, { ok: true, scope, ...out });
        return;
      }
      if (scope === "failed" || scope === "all") {
        out.results = resultsLib.clearResults({ mode: body.includeCreated === true ? "all" : "failed" });
      } else if (scope === "non_created") {
        out.results = resultsLib.clearResults({ mode: "non_created" });
      } else if (scope === "stats_all") {
        out.results = resultsLib.clearResults({ mode: "all" });
      }
      if (scope === "cooldowns" || scope === "all") {
        out.cooldownsReset = gmailPoolLib.resetCooldowns();
        gmailLib.resetConsumedIds();
        atomicMailLib.resetSeenCodes();
        runner.failedLocations.clear();
        runner.workingLocation = null;
      }
      if (scope === "log" || scope === "all") {
        runner.logLines = [];
        out.logCleared = true;
      }
      if (scope === "invites_exhausted") {
        out.invites = invitePoolLib.clearPool({ keepActive: true });
        const nxt = invitePoolLib.nextAvailableCode();
        runner.initialInviteCode = nxt ? nxt.code : "";
      } else if (scope === "invites_all") {
        out.invites = invitePoolLib.clearPool({ keepActive: false });
        runner.initialInviteCode = "";
      }
      if (!Object.keys(out).length) {
        sendJson(res, 400, { error: "Unknown reset scope." });
        return;
      }
      sendJson(res, 200, { ok: true, scope, ...out });
      return;
    }

    if (req.method === "POST" && pathname === "/api/log/clear") {
      runner.logLines = [];
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/logs/latest") {
      const tail = parseInt(url.searchParams.get("tail") || "500", 10) || 500;
      const text = logger.readLatestLog(tail);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(text || "No persisted log lines yet.\n");
      return;
    }

    if (req.method === "GET" && pathname === "/api/debug") {
      sendJson(res, 200, {
        logFile: logger.logFilePath(),
        debugDir: logger.debugDirPath(),
        artifacts: logger.listDebugArtifacts(),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/debug/file") {
      const name = path.basename(String(url.searchParams.get("name") || ""));
      if (!name || !/\.(json|png)$/i.test(name)) {
        sendJson(res, 400, { error: "Invalid artifact filename." });
        return;
      }
      const target = path.join(logger.debugDirPath(), name);
      if (!fs.existsSync(target)) {
        sendJson(res, 404, { error: "Artifact not found." });
        return;
      }
      res.writeHead(200, {
        "Content-Type": name.toLowerCase().endsWith(".png") ? "image/png" : "application/json; charset=utf-8",
      });
      res.end(fs.readFileSync(target));
      return;
    }

    if (req.method === "GET" && pathname === "/api/results.csv") {
      const csv = resultsLib.toCsv(resultsLib.loadResults());
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="results.csv"',
      });
      res.end(csv);
      return;
    }

    sendJson(res, 404, { error: "Not found." });
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) console.error("Creator error:", err.message);
    sendJson(res, status, { error: status < 500 ? err.message : "Server error." });
  }
});

if (require.main === module) {
  // Ctrl+C / terminal close must never orphan openvpn.exe: stop the
  // run, drop the VPN tunnel, close the HTTP server, then exit.
  // (2026-12-01: the 20:03 run was killed with Ctrl+C and its openvpn
  // kept holding the single ovpn-dco adapter — every later connect
  // failed "in use or disabled".)
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(`⚠️  Port ${PORT} is already in use — Muse Account Creator is already running at http://${HOST}:${PORT}`);
      process.exit(0);
    }
    console.error("Server error:", err.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`🛠️  HM Muse Account Creator: http://${HOST}:${PORT}`);
    try {
      const mails = emailListLib.readEmailList();
      console.log(`📧 Mails: email.txt (${mails.length} mail(s) — already-created ones are skipped on a re-run)`);
    } catch (err) {
      console.log(`📧 Mails: ${err.message}`);
    }
    console.log(`📁 Results: data/results.json (import into the panel later)`);
    console.log(`👤 Creation Gmail: ${process.env.CREATOR_GMAIL || "(not set — add CREATOR_GMAIL to .env)"} (every account signs up with this Gmail; Settings opens after the chat loads so the mail can be changed to the next muse-mail)`);
    console.log(`📬 Domain-mail OTP: HM Inbox (hminbox.bond — addresses must be Shared on hminbox.bond/mails)${process.env.FORWARD_GMAIL ? "; legacy OTP inbox: " + process.env.FORWARD_GMAIL : ""}`);
    if (!(process.env.SURFSHARK_USER && process.env.SURFSHARK_PASS) && !(process.env.OPENVPN_USER && process.env.OPENVPN_PASS)) {
      console.warn("⚠️  SURFSHARK_USER / SURFSHARK_PASS (or OPENVPN_USER / OPENVPN_PASS) are not set — add them to .env before creating.");
    }
  });
}

let shuttingDown = false;

/**
 * Best-effort graceful shutdown: stop the run, drop the VPN tunnel,
 * close the HTTP server, then exit. `deps` is for tests: { runner,
 * server, exit } — defaults are this module's runner/server and
 * process.exit. Runs once; never hangs (5s force-exit backstop).
 *
 * The run is stopped fire-and-forget (stop() waits for the run to
 * wind down, which can take a while — the exit below does not wait
 * for it); the VPN disconnect IS awaited, so the tunnel is down
 * before the process goes away.
 */
async function shutdown(signal, deps = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  const r = deps.runner || runner;
  const s = deps.server || server;
  const exit = deps.exit || process.exit;
  console.log("\n" + signal + " — shutting down, disconnecting VPN …");
  try {
    const p = r.stop();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch { /* best effort */ }
  try {
    if (teach && teach.active) await teach.stop();
  } catch { /* best effort */ }
  try {
    await r.disconnectVpn();
  } catch { /* best effort */ }
  const done = () => exit(0);
  try {
    s.close(done);
  } catch {
    done();
  }
  // Backstop, unref'd: it must not hold the process open on its own
  // (in tests, or after a clean close). If close() hangs, the open
  // server handle keeps the loop alive, so this still fires.
  setTimeout(() => exit(0), 5000).unref();
}

module.exports = { server, runner, shutdown };
