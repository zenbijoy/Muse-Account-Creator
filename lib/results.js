/**
 * results.js — the creator's output file.
 * ================================
 * Every account the script creates (or fails on) is appended to
 * data/results.json — one line per account, written atomically
 * (tmp file + rename) so a crash can never half-write it:
 *   {
 *     gmail,            // the mail the account ends up on: the
 *                       // target muse-mail when the email change
 *                       // succeeded (status "created"); the
 *                       // creation Gmail when the change did not
 *                       // happen (status "created_needs_email_change");
 *                       // the target muse-mail on a failed row.
 *     domainMail,       // the target muse-mail from email.txt
 *     signupGmail,      // the creation Gmail the account was created
 *                       // with (the plain CREATOR_GMAIL — the SAME
 *                       // Gmail for every account; signup with a
 *                       // variant does not work). "" on rows from
 *                       // before the creation Gmail was recorded.
 *     createdAt,        // ISO time the signup OTP was accepted — the
 *                       // account's creation time. The panel's 48h
 *                       // timer runs from here. null when creation failed.
 *     accessedAt,       // ISO time the chat first loaded (waitlist
 *                       // bypassed) — null when it never did.
 *     status,           // created | created_needs_email_change |
 *                       // failed | stopped
 *     error,            // short error text when status is failed
 *                       // (or why the email change did not happen)
 *     vpnLocation,      // US location id that worked ("" when none)
 *     finishedAt        // ISO time this row was written
 *   }
 *
 * "created" rows are the import source for the panel — their gmail
 * is the muse-mail, so a re-run skips exactly those mails.
 * "created_needs_email_change" rows are accounts that exist on the
 * creation Gmail but were never switched to their target mail:
 * the target mail has no "created" row, so a re-run retries it
 * (the retry signs in to the existing account and opens Settings
 * again), and the fuel import skips these rows until the change
 * is done.
 *
 * This file is the import source for the panel: Hanzla (or a later
 * import step) reads it and adds the accounts to the panel with their
 * createdAt. The script NEVER writes to the panel's Firestore —
 * no panel credentials live on the laptop.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");
// CREATOR_RESULTS_FILE overrides the path (used by the runner test so
// it never touches the real data/results.json).
const RESULTS_FILE = process.env.CREATOR_RESULTS_FILE || path.join(DATA_DIR, "results.json");

function ensureDataDir(filePath) {
  const dir = filePath ? path.dirname(filePath) : DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
}

function loadResults(resultsFile) {
  const file = resultsFile || RESULTS_FILE;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function toCsv(rows) {
  const headers = [
    "gmail",
    "domainMail",
    "signupGmail",
    "status",
    "tag",
    "inviteCode",
    "inviteLink",
    "redeemCodeUsed",
    "note",
    "createdAt",
    "accessedAt",
    "vpnLocation",
    "error",
    "finishedAt",
  ];
  const esc = (v) => {
    let s = String(v ?? "");
    // Guard against Excel CSV formula injection
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(headers.map((h) => esc(r[h])).join(","));
  }
  return lines.join("\n") + "\n";
}

function saveResults(rows, resultsFile) {
  const file = resultsFile || RESULTS_FILE;
  ensureDataDir(file);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
  if (!resultsFile || resultsFile === RESULTS_FILE) {
    const csvFile = file.replace(/\.json$/i, ".csv");
    const csvTmp = csvFile + ".tmp";
    try {
      fs.writeFileSync(csvTmp, toCsv(rows), "utf8");
      fs.renameSync(csvTmp, csvFile);
    } catch (err) {
      try { fs.unlinkSync(csvTmp); } catch { /* ignore */ }
      // Excel locks results.csv while open on Windows (EBUSY) — never
      // crash the batch after results.json is already safely saved!
      console.warn("[results] Could not update results.csv (close Excel if open):", err.message);
    }
  }
}

/** Append one result row (adds finishedAt) and return the row. */
function appendResult(row, resultsFile) {
  const rows = loadResults(resultsFile);
  const full = {
    gmail: row.gmail || "",
    domainMail: row.domainMail || "",
    signupGmail: row.signupGmail || "",
    createdAt: row.createdAt || null,
    accessedAt: row.accessedAt || null,
    status: row.status || "failed",
    tag: row.tag || "",
    note: row.note || "",
    inviteCode: row.inviteCode || "",
    inviteLink: row.inviteLink || "",
    redeemCodeUsed: row.redeemCodeUsed || "",
    error: row.error || "",
    vpnLocation: row.vpnLocation || "",
    finishedAt: row.finishedAt || new Date().toISOString(),
  };
  rows.push(full);
  saveResults(rows, resultsFile);
  return full;
}

/** Update an existing account row by gmail + finishedAt (picks latest match when finishedAt is omitted). */
function updateResult(match, patch, resultsFile) {
  const rows = loadResults(resultsFile);
  const targetMail = String((match && match.gmail) || "").toLowerCase();
  const targetTime = String((match && match.finishedAt) || "");
  let idx = -1;
  if (targetTime) {
    idx = rows.findIndex(
      (r) => String(r.gmail || "").toLowerCase() === targetMail && r.finishedAt === targetTime
    );
  } else {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i].gmail || "").toLowerCase() === targetMail) {
        idx = i;
        break;
      }
    }
  }
  if (idx === -1) return null;
  const allowed = ["status", "tag", "note", "inviteCode", "inviteLink", "redeemCodeUsed", "error"];
  for (const k of allowed) {
    if (patch && patch[k] !== undefined) rows[idx][k] = String(patch[k]);
  }
  saveResults(rows, resultsFile);
  return rows[idx];
}

/**
 * Automatically tag older incomplete rows for `domainMail` once a row
 * achieves `status: "created"`, so users never have to clean up retry
 * rows manually while keeping audit history intact.
 */
function markPriorRowsResolved(domainMail, completedFinishedAt, resultsFile) {
  const key = String(domainMail || "").trim().toLowerCase();
  if (!key) return 0;
  const rows = loadResults(resultsFile);
  let changed = 0;
  for (const r of rows) {
    const rKey = String(r.domainMail || r.gmail || "").trim().toLowerCase();
    if (rKey !== key) continue;
    if (completedFinishedAt && r.finishedAt === completedFinishedAt) continue;
    if (r.status === "created") continue;
    if (r.tag === "Superseded") continue;
    r.tag = "Superseded";
    const stamp = completedFinishedAt || new Date().toISOString();
    r.note = r.note ? `${r.note} | Auto-completed ${stamp}` : `Auto-completed ${stamp}`;
    changed++;
  }
  if (changed > 0) saveResults(rows, resultsFile);
  return changed;
}

/**
 * Compute accurate dashboard counts by unique target account:
 * once an account has ANY "created" row, its older retry/failure rows
 * never inflate pending/failed counts.
 */
function summarizeResults(rows) {
  const byMail = new Map();
  for (const r of rows || []) {
    const key = String(r.domainMail || r.gmail || "").trim().toLowerCase();
    if (!key) continue;
    const prev = byMail.get(key);
    if (!prev) {
      byMail.set(key, r.status || "failed");
    } else if (prev === "created") {
      // Never downgrade a completed account
      continue;
    } else {
      byMail.set(key, r.status || prev);
    }
  }
  let createdCount = 0;
  let pendingChangeCount = 0;
  let failedCount = 0;
  let stoppedCount = 0;
  for (const status of byMail.values()) {
    if (status === "created") createdCount++;
    else if (/^created_needs_/.test(status)) pendingChangeCount++;
    else if (status === "failed") failedCount++;
    else if (status === "stopped") stoppedCount++;
  }
  return { createdCount, pendingChangeCount, failedCount, stoppedCount, uniqueAccounts: byMail.size };
}

/** Clear result rows safely based on mode: "failed" | "non_created" | "all". */
function clearResults({ mode = "failed" } = {}, resultsFile) {
  const rows = loadResults(resultsFile);
  let kept = rows;
  if (mode === "failed") {
    kept = rows.filter((r) => r.status !== "failed");
  } else if (mode === "non_created") {
    kept = rows.filter((r) => r.status === "created");
  } else if (mode === "all") {
    kept = [];
  }
  const removed = rows.length - kept.length;
  saveResults(kept, resultsFile);
  return { removed, remaining: kept.length };
}

module.exports = {
  DATA_DIR,
  RESULTS_FILE,
  loadResults,
  saveResults,
  appendResult,
  updateResult,
  markPriorRowsResolved,
  summarizeResults,
  clearResults,
  toCsv,
};
