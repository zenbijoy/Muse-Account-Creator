/**
 * harvester.js — Grab invite codes from already-created Muse accounts.
 * ===================================================================
 * Opens a visible browser window to muse.ai, optionally pre-fills the
 * account's email, waits for login to complete (chat loads), opens the
 * Invite modal, extracts the account's referral/invite code, and saves
 * it directly into the smart Invite Pool (data/invite-pool.json) with
 * the requested maxUses (3 for normal accounts, 10 for legacy account).
 */
"use strict";

const creator = require("./creator");
const invitePool = require("./invitepool");
const logger = require("./logger");

let _active = false;

function isHarvesting() {
  return _active;
}

async function harvestExistingAccount({ email = "", maxUses = 3, priority = 10, note = "", onLog = () => {} } = {}) {
  if (_active) throw new Error("An invite harvest session is already open.");
  _active = true;
  let browser = null;
  try {
    const { chromium } = require("playwright");
    onLog("Harvest: opening browser to grab invite code" + (email ? " for " + email : "") + " …");
    browser = await chromium.launch({ headless: false, slowMo: 50 });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(creator.MUSE_BASE_URL || "https://muse.ai", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});

    // Best-effort prefill email if provided
    if (email) {
      const input = await creator.findEmailInput(page, { timeoutMs: 8000, pollMs: 300 }).catch(() => null);
      if (input) {
        await input.fill(email).catch(() => {});
        onLog("Harvest: pre-filled " + email + " — complete login/OTP in the browser window.");
      }
    }

    // Wait up to 3 minutes for the user to log in and reach the Invite button
    const deadline = Date.now() + 180000;
    let inviteCode = "";
    let inviteLink = "";
    let stats = { remaining: null, max: null, used: null, exhausted: false };
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new Error("Browser window was closed before grabbing invite code.");
      try {
        const inviteBtn = await creator.findControlMatching(page, /^\s*invite\s*$/i).catch(() => null);
        if (inviteBtn) {
          onLog("Harvest: Invite button found — opening modal …");
          const inviteEl = inviteBtn.el || inviteBtn;
          await inviteEl.click({ timeout: 2500 }).catch(() => {});
          await creator.waitForInviteModalReady(page, { timeoutMs: 12000, pollMs: 350 });
          await new Promise((r) => setTimeout(r, 300));
          await creator.revealScratchCard(page, { onLog });
          const text = await page.evaluate(() => {
            const dlg = document.querySelector('[role="dialog"], [aria-modal="true"]');
            const scope = dlg || document.body;
            const vals = Array.from(scope.querySelectorAll("input, code, [data-testid*='code' i]"))
              .map((el) => el.value || el.innerText || "")
              .join(" ");
            const hrefs = Array.from(scope.querySelectorAll("a[href]"))
              .map((a) => a.getAttribute("href") || a.href || "")
              .join(" ");
            return (scope ? scope.innerText : "") + "\n" + vals + "\n" + hrefs;
          }).catch(() => "");
          inviteLink = creator.extractInviteLink(text);
          inviteCode = creator.extractInviteCode(text, "");
          stats = creator.extractRemainingUses(text);
          if (inviteCode) {
            const remLabel = stats.remaining !== null ? (stats.remaining + " left") : "auto-detect";
            onLog("Harvest: extracted " + inviteCode + (inviteLink ? " | " + inviteLink : "") + " (" + remLabel + ")!");
            break;
          }
        }
      } catch { /* keep polling */ }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!inviteCode) {
      await logger.saveDebugArtifact({
        page,
        step: "harvest-no-code",
        reason: "Timed out waiting for invite code/link inside Invite modal.",
        meta: { email },
        onLog,
      });
      throw new Error("Timed out waiting for invite code (no Invite modal code found).");
    }
    const explicitMax = maxUses && String(maxUses).toLowerCase() !== "auto" ? parseInt(maxUses, 10) : null;
    const entry = invitePool.addCode({
      code: inviteCode,
      inviteLink,
      maxUses: stats.max !== null ? stats.max : explicitMax,
      remaining: stats.remaining !== null ? stats.remaining : null,
      used: stats.used !== null ? stats.used : 0,
      priority: Number.isFinite(Number(priority)) ? Number(priority) : (stats.remaining && stats.remaining > 3 ? 100 : 10),
      sourceEmail: email,
      note: note || "Harvested live (auto-detected)",
    });
    return entry;
  } finally {
    _active = false;
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { isHarvesting, harvestExistingAccount };
