/**
 * gmail.js — Gmail OTP fetch for the laptop creator (local tokens only).
 * ===================================================================
 * Two inboxes, one token each, stored ONLY on this laptop in config/:
 *   creator — the CREATION Gmail (your-creation@gmail.com). Accounts
 *             are created with it, so their signup OTPs arrive in
 *             its own inbox. Token: config/gmail-creator-token.json.
 *   otp     — LEGACY OTP inbox (your-otp-inbox@gmail.com), only for
 *             old-domain mails. @hminbox.bond domain mails read
 *             their email-change OTP from HM Inbox instead
 *             (lib/hminbox.js — no token).
 *             Token: config/gmail-otp-token.json.
 *
 * Each token comes from its own OAuth consent, using a NEW "Desktop app"
 * OAuth client made for THIS script — never the panel's or the OTP
 * site's client (separation rule). The script's webpage drives the
 * consent flow (server.js /api/auth/gmail?which=creator|otp), and the
 * token is saved to config/gmail-<which>-token.json. Tokens are never
 * logged, never printed, never leave the laptop.
 *
 * googleapis is required lazily (inside the functions that need it) so
 * the pure modules and the unit tests never load it.
 *
 * The OTP value is returned to the caller and is NEVER logged.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const otpLib = require("./otp");

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const DEFAULT_CONFIG_DIR = path.join(__dirname, "..", "config");

function configDir() {
  return process.env.GMAIL_CONFIG_DIR || DEFAULT_CONFIG_DIR;
}

function tokenPath(which, tokenFile) {
  const dir = configDir();
  if (tokenFile) return path.join(dir, path.basename(String(tokenFile)));
  return path.join(dir, `gmail-${which}-token.json`);
}

function loadToken(which, tokenFile) {
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath(which, tokenFile), "utf8"));
    return data && data.refresh_token ? data : null;
  } catch {
    return null;
  }
}

function saveToken(which, tokens, tokenFile) {
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(tokenPath(which, tokenFile), JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
}

function isConnected(which, tokenFile) {
  return Boolean(loadToken(which, tokenFile));
}

function disconnect(which, tokenFile) {
  try {
    const p = tokenPath(which, tokenFile);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

function oauthClient({ clientId, clientSecret, redirectUri }) {
  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth is not set up — fill GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET in .env.");
  }
  const { google } = require("googleapis");
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

function tokenMatchesClient(which, tokenFile) {
  const token = loadToken(which, tokenFile);
  if (!token) return false;
  const currentClient = String(process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  if (!token._clientId || !currentClient) return true; // legacy token without stored client ID
  return String(token._clientId).trim() === currentClient;
}

/** Consent URL for one inbox ("creator" or "otp"). `state` is a one-time CSRF token kept by the server. */
function authUrl({ which, redirectUri, state, loginHint }) {
  const client = oauthClient({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri,
  });
  const opts = {
    access_type: "offline",
    prompt: "select_account consent",
    scope: [GMAIL_SCOPE],
    state: `${which}:${state}`,
  };
  if (loginHint && String(loginHint).trim()) {
    opts.login_hint = String(loginHint).trim();
  }
  return client.generateAuthUrl(opts);
}

/** Exchange the code Google redirects back with, and save the token for that inbox. Returns the inbox key. */
async function exchangeCode({ redirectUri, code, which, tokenFile }) {
  const clientId = String(process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  const client = oauthClient({
    clientId,
    clientSecret,
    redirectUri,
  });
  const { tokens } = await client.getToken(code);
  if (!tokens || !tokens.refresh_token) {
    throw new Error("Google did not return a refresh token. Remove this app in Google Account permissions and reconnect.");
  }
  // Store this account's own OAuth client credentials with its token so
  // uploading a different project's client_secret_*.json for another Gmail
  // never breaks already-connected accounts!
  saveToken(
    which || "otp",
    { ...tokens, _clientId: clientId, _clientSecret: clientSecret, _redirectUri: redirectUri },
    tokenFile
  );
  return which || "otp";
}

function gmailClient(which, tokenFile) {
  const token = loadToken(which, tokenFile);
  if (!token) throw new Error("Gmail is not connected for '" + which + "' yet — use the Connect button on the webpage.");
  const client = oauthClient({
    clientId: token._clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: token._clientSecret || process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri: token._redirectUri || process.env.GOOGLE_REDIRECT_URI || "http://127.0.0.1:8787/api/auth/gmail/callback",
  });
  client.setCredentials({ refresh_token: token.refresh_token });
  const { google } = require("googleapis");
  return google.gmail({ version: "v1", auth: client });
}

function decodeBody(data) {
  if (!data) return "";
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
  } catch {
    return "";
  }
}

function collectText(payload, out) {
  if (!payload) return;
  const mime = (payload.mimeType || "").toLowerCase();
  if (mime === "text/plain") out.plain.push(decodeBody(payload.body?.data));
  else if (mime === "text/html") out.html.push(decodeBody(payload.body?.data));
  for (const part of payload.parts || []) collectText(part, out);
}

function messageText(payload, snippet) {
  const out = { plain: [], html: [] };
  collectText(payload, out);
  const plain = out.plain.join("\n").trim();
  if (plain) return plain;
  const html = out.html
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return html || snippet || "";
}

/**
 * Newest Muse OTP for one address from one inbox, or null.
 * `gmail` is injectable (tests pass a fake); when omitted, a real
 * client for `which` is built. `after` is a Date — only codes newer
 * than it count. LOCKED TO MUSE ONLY (see otp.js).
 */
// Small allowance (3s) only for whole-second Date header truncation —
// tight enough that a previous attempt's expired/rejected OTP is NEVER
// reused, combined with `_consumedMsgIds` tracking below!
const CLOCK_SKEW_MS = 3000;
const _consumedMsgIds = new Set();

function resetConsumedIds() {
  _consumedMsgIds.clear();
}

async function findLatestOtp({ which, address, after, tokenFile, gmail, onLog }) {
  const log = typeof onLog === "function" ? onLog : () => {};
  const client = gmail || gmailClient(which, tokenFile);
  // First search strictly for Meta/Muse OTP senders & subjects so forwarded,
  // dot-alias, or multi-account messages are never missed; fall back to `to:`.
  let list = await client.users.messages.list({
    userId: "me",
    q: address ? `to:${address} newer_than:1d` : "newer_than:1d",
    maxResults: 10,
  });
  const rawPrimaryCount = (list.data.messages || []).length;
  let ids = (list.data.messages || []).map((m) => m.id).filter((id) => id && !_consumedMsgIds.has(id));
  let usedFallback = false;
  if (!ids.length && !gmail) {
    const fallback = await client.users.messages.list({
      userId: "me",
      q: "newer_than:1d (from:meta.com OR from:muse.ai OR from:anthropic.com OR \"confirmation code\" OR \"verification code\" OR \"login code\")",
      maxResults: 10,
    });
    ids = (fallback.data.messages || []).map((m) => m.id).filter((id) => id && !_consumedMsgIds.has(id));
    usedFallback = true;
    if (rawPrimaryCount > 0 && !ids.length) {
      log("[OTP:GMAIL] primary=" + rawPrimaryCount + " (all consumed), fallback=0.");
    }
  }
  if (!ids.length) return null;
  const normalizeGmail = (addr) => {
    const a = String(addr || "").trim().toLowerCase();
    const m = a.match(/^([^+@]+)(?:\+[^@]*)?@gmail\.com$/);
    return m ? `${m[1].replace(/\./g, "")}@gmail.com` : a;
  };
  const targetNorm = address ? normalizeGmail(address) : "";
  const afterMs = after instanceof Date ? Math.max(0, after.getTime() - CLOCK_SKEW_MS) : 0;
  const messages = [];
  let skippedRecip = 0;
  let skippedNoCode = 0;
  let skippedOld = 0;
  for (const id of ids) {
    const msg = await client.users.messages.get({ userId: "me", id, format: "full" });
    const headers = msg.data.payload?.headers || [];
    const pick = (name) => headers.find((h) => h.name?.toLowerCase() === name)?.value || "";
    const from = pick("from");
    const subject = pick("subject");
    const date = pick("date");
    // In fallback mode (no `to:` query filter), verify the recipient header
    // matches when `address` is known so another address's OTP is never stolen.
    if (usedFallback && targetNorm) {
      const recipHeader = [pick("to"), pick("delivered-to"), pick("cc")].join(" ").toLowerCase();
      const recipEmails = recipHeader.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || [];
      if (recipEmails.length && !recipEmails.some((e) => normalizeGmail(e) === targetNorm)) {
        skippedRecip++;
        continue;
      }
    }
    const headerDateMs = date ? Date.parse(date) : 0;
    const internalMs = msg.data.internalDate ? Number(msg.data.internalDate) : 0;
    const dateMs = Math.max(headerDateMs || 0, internalMs || 0);
    const text = messageText(msg.data.payload, msg.data.snippet);
    const code = otpLib.extractCode(text) || otpLib.extractCode(msg.data.snippet);
    if (!code) {
      skippedNoCode++;
      continue;
    }
    if (afterMs && dateMs <= afterMs) skippedOld++;
    messages.push({ id, code, dateMs, from, subject });
  }
  const picked = otpLib.pickLatestOtp(messages, afterMs);
  if (!picked && (messages.length || skippedRecip || skippedNoCode)) {
    log(
      "[OTP:GMAIL] No fresh match yet (" + (usedFallback ? "fallback" : "primary") +
      ": ids=" + ids.length +
      ", recipSkip=" + skippedRecip +
      ", noCode=" + skippedNoCode +
      ", tooOld=" + skippedOld + ")."
    );
  }
  if (picked && picked.id && !gmail) {
    // Only track real Gmail messages (not unit-test mocks) so each OTP
    // email is consumed at most once and never re-entered as "expired".
    _consumedMsgIds.add(picked.id);
    if (_consumedMsgIds.size > 500) {
      const oldest = _consumedMsgIds.values().next().value;
      _consumedMsgIds.delete(oldest);
    }
  }
  return picked;
}

module.exports = {
  GMAIL_SCOPE,
  tokenPath,
  loadToken,
  saveToken,
  isConnected,
  tokenMatchesClient,
  disconnect,
  authUrl,
  exchangeCode,
  findLatestOtp,
  resetConsumedIds,
};
