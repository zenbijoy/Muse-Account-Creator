/**
 * cardstore.js — Local persistent storage for age-verification card info.
 * =====================================================================
 * Stored ONLY on this laptop in `config/card-info.json` (gitignored under
 * `config/*`, file mode 0o600). Raw card numbers and CVC are NEVER logged
 * and NEVER returned by GET/status APIs — only masked metadata (`last4`,
 * `expiry`, `name`, `zip`).
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_CARD_FILE = path.join(__dirname, "..", "config", "card-info.json");

function isRunningInTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  return Array.isArray(process.argv) && process.argv.some((a) => /\.test\.js$/i.test(String(a)));
}

function cardFilePath(filePath) {
  return filePath || process.env.CREATOR_CARD_FILE || DEFAULT_CARD_FILE;
}

function normalizeCard(card) {
  if (!card || typeof card !== "object") return null;
  const number = String(card.number || "").trim();
  if (!number) return null;
  return {
    number,
    expiry: String(card.expiry || "").trim(),
    cvc: String(card.cvc || "").trim(),
    name: String(card.name || "").trim(),
    zip: String(card.zip || "").trim(),
  };
}

function loadCardInfo(filePath) {
  if (!filePath && !process.env.CREATOR_CARD_FILE && isRunningInTest()) return null;
  try {
    const raw = fs.readFileSync(cardFilePath(filePath), "utf8");
    const parsed = JSON.parse(raw);
    return normalizeCard(parsed);
  } catch {
    return null;
  }
}

function saveCardInfo(card, filePath) {
  const norm = normalizeCard(card);
  if (!filePath && !process.env.CREATOR_CARD_FILE && isRunningInTest()) return norm;
  const target = cardFilePath(filePath);
  if (!norm) {
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch { /* ignore */ }
    return null;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(norm, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  return norm;
}

function publicCardMeta(card) {
  const norm = normalizeCard(card);
  if (!norm) return { hasCardInfo: false, last4: "", expiry: "", name: "", zip: "" };
  const digits = norm.number.replace(/\D/g, "");
  return {
    hasCardInfo: true,
    last4: digits.length >= 4 ? digits.slice(-4) : "",
    expiry: norm.expiry,
    name: norm.name,
    zip: norm.zip,
  };
}

module.exports = { DEFAULT_CARD_FILE, cardFilePath, loadCardInfo, saveCardInfo, publicCardMeta };
