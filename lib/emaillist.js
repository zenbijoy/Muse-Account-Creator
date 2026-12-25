/**
 * emaillist.js — the TARGET mails to switch accounts to, from email.txt.
 * ======================================================================
 * The batch reads its target muse-mails from email.txt in this folder
 * (one mail per line, blanks + # comments skipped, duplicates
 * removed). Each account is created with the creation Gmail first,
 * then its email is changed to the next mail in this list, in order.
 * Hanzla keeps the file on his laptop — it is gitignored and never
 * committed. Mails that already have accounts are NOT in it (as of
 * 2 Dec 2026 it holds 87 mails: muse9 and muse23 were removed after
 * Hanzla found they were already created, on top of the 11 set
 * aside earlier).
 *
 * Missing or empty file = fail fast with a clear human message,
 * before any browser opens. Invalid lines fail fast too, naming
 * the lines — a typo must not silently become a skipped mail.
 * CREATOR_EMAIL_LIST_FILE overrides the path (used by the tests).
 */
"use strict";

const fs = require("fs");
const path = require("path");

const EMAIL_LIST_FILE =
  process.env.CREATOR_EMAIL_LIST_FILE || path.join(__dirname, "..", "email.txt");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Parse email.txt text into the ordered, de-duplicated mail list.
 * Throws on an empty list or on lines that are not email addresses
 * (naming them), so a bad file never starts a run.
 */
function parseEmailListText(text) {
  const seen = new Set();
  const emails = [];
  const invalid = [];
  for (const rawLine of String(text || "").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!EMAIL_RE.test(line)) {
      invalid.push(line);
      continue;
    }
    const mail = line.toLowerCase();
    if (!seen.has(mail)) {
      seen.add(mail);
      emails.push(mail);
    }
  }
  if (invalid.length) {
    throw new Error(
      "email.txt has " + invalid.length + " line(s) that are not email addresses: " +
        invalid.slice(0, 5).join(", ") +
        (invalid.length > 5 ? " (+" + (invalid.length - 5) + " more)" : "") +
        " — fix or remove those lines."
    );
  }
  if (!emails.length) {
    throw new Error("email.txt is empty — put one mail per line in it.");
  }
  return emails;
}

/**
 * Read the mail list from disk. Throws a clear message when the
 * file is missing (it lives on the laptop, next to server.js).
 */
function readEmailList(filePath) {
  const file = filePath || EMAIL_LIST_FILE;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(
      "email.txt not found (" + file + ") — put one mail per line in email.txt in this folder."
    );
  }
  return parseEmailListText(text);
}

/**
 * Generate unique dot-trick variants of an email address (like Mailmeteor).
 * E.g. "yourname@atomicmail.io" -> ["yourname@...", "y.ourname@...", ...].
 * Keeps dots non-consecutive and never at the start or end of the local part.
 */
function generateDotVariants(baseEmail, maxCount = 200) {
  const clean = String(baseEmail || "").trim();
  const m = clean.match(/^([^\s@]+)@([^\s@]+\.[^\s@]+)$/);
  if (!m) throw new Error("Enter a valid email address (e.g. yourname@atomicmail.io).");
  // Preserve the original case: only the dots are inserted into the local
  // part, never lowercased (Muse/atomc mail can treat case as significant).
  const rawLocal = m[1].split("+")[0].replace(/\./g, "");
  const domain = m[2];
  if (!rawLocal) {
    throw new Error("Enter a valid email address with characters before @ (e.g. yourname@atomicmail.io).");
  }
  if (rawLocal.length < 2) return [rawLocal + "@" + domain];
  const slots = rawLocal.length - 1;
  const limit = Math.max(1, Math.min(2000, parseInt(maxCount, 10) || 200));
  const out = [];
  const maxMasks = slots >= 20 ? 1 << 20 : 1 << slots;
  for (let mask = 0; mask < maxMasks && out.length < limit; mask++) {
    let local = rawLocal[0];
    for (let i = 0; i < slots; i++) {
      if ((mask >> i) & 1) local += ".";
      local += rawLocal[i + 1];
    }
    out.push(local + "@" + domain);
  }
  return out;
}

module.exports = { EMAIL_LIST_FILE, parseEmailListText, readEmailList, generateDotVariants };
