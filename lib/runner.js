/**
 * runner.js — the batch run: state, gaps, OTP provider, Stop.
 * ==========================================================
 * One run = every mail in email.txt (one per line), one at a time,
 * in order: create an account on that mail, record the result, then
 * wait the batch's gap before the next one. Every account is created
 * with the SAME plain creation Gmail (CREATOR_GMAIL —
 * your-creation@gmail.com): signup with a Gmail variant does not
 * work, so there is no per-account variant anymore. After the chat
 * loads, the engine only opens Settings — Hanzla changes the mail
 * to the target muse-mail there himself (he will dictate the steps
 * later) — so every row comes back "created_needs_email_change"
 * until then. The run is idempotent: mails that already have a
 * "created" row in data/results.json are skipped, so a re-run only
 * attempts the mails still missing.
 * The gap is set on the webpage ("Gap after each account",
 * seconds, 0 = no gap, the default) — the .env CREATE_GAP_MIN/MAX_MS
 * values are only the fallback when the batch sends no gap.
 * The batch remembers the US location that worked and tries it first
 * for the next account (one working location yields 10–20 accounts).
 * The VPN tunnel stays up across the batch and is disconnected only
 * when the run ends or is stopped.
 *
 * OTP provider: signup codes come from the creation Gmail (Gmail
 * auto-fetch when connected on the webpage). Domain-mail codes
 * (the email-change confirmation) come from HM Inbox
 * (hminbox.bond, lib/hminbox.js) — the muse-mails live there
 * since 12 Dec 2026, so no OTP Gmail token is needed for them;
 * old-domain mails still use the Gmail OTP inbox
 * (your-otp-inbox@gmail.com, where HM Mails forwarded). When no
 * auto-fetch applies, it asks the webpage — a manual OTP box
 * appears, Hanzla types the code, POST /api/otp resolves it.
 * Every wait is visible in the log with attempts + time left,
 * and the Stop button ends any wait within ~1s.
 *
 * OTP values are never stored in the log — only "OTP found" lines.
 */
"use strict";

const creator = require("./creator");
const gmailLib = require("./gmail");
const gmailPoolLib = require("./gmailpool");
const hmInboxLib = require("./hminbox");
const atomicMailLib = require("./atomicmail");
const invitePoolLib = require("./invitepool");
const otpLib = require("./otp");
const resultsLib = require("./results");
const emailListLib = require("./emaillist");
const cardStore = require("./cardstore");
const decision = require("./decision");
const logger = require("./logger");
const { VpnController, parseCountryList, readLocations, groupByCountry, COUNTRY_NAMES, DEFAULT_COUNTRIES } = require("./vpn");

const CREATE_GAP_MIN_MS = parseInt(process.env.CREATE_GAP_MIN_MS || "120000", 10);
const CREATE_GAP_MAX_MS = parseInt(process.env.CREATE_GAP_MAX_MS || "300000", 10);
const MANUAL_OTP_TIMEOUT_MS = parseInt(process.env.MANUAL_OTP_TIMEOUT_MS || "300000", 10);
const OTP_POLL_MAX_MS = parseInt(process.env.OTP_POLL_MAX_MS || "120000", 10);
const MAX_LOG_LINES = 1000; // a whole 10-account run stays visible on the webpage (was 200 — early lines vanished)

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomGapMs(min, max) {
  const lo = Math.max(0, min);
  const hi = Math.max(lo, max);
  return Math.round(lo + Math.random() * (hi - lo));
}

class Runner {
  constructor({ createFn, vpnFactory, maxFinishRetries = 2 } = {}) {
    this._createFn = createFn || creator.createAccount;
    this._vpnFactory = vpnFactory || ((opts) => new VpnController(opts));
    this.maxFinishRetries = Math.max(0, Number.isFinite(Number(maxFinishRetries)) ? Number(maxFinishRetries) : 2);
    this.running = false;
    this.stopped = false;
    this.paused = false;
    this.current = null; // { index, total, gmail, step }
    this.logLines = []; // [{ t, msg }]
    this.workingLocation = null;
    this.failedLocations = new Set(); // city ids that failed in this run — never re-tried
    this.countries = null; // country codes for the current run (null = default list)
    this.pendingOtp = null; // { id, address, purpose, resolve, reject, deadlineMs }
    this.pendingPause = null; // { reason, resolve }
    this.cardInfo = cardStore.loadCardInfo(); // persisted locally in config/card-info.json (gitignored, never logged)
    this.initialInviteCode = ""; // starting invite code to redeem on first account
    this.headed = false; // show the browser window this run (checkbox or CREATOR_HEADED=1)
    this._currentCreatorAccount = null; // active pool account for the current attempt
    this._vpn = null;
    this._runPromise = null;
  }

  /** The .ovpn folder (OVPN_DIR or config/ovpn). */
  ovpnDir() {
    return process.env.OVPN_DIR || require("path").join(__dirname, "..", "config", "ovpn");
  }

  /** Active main creation Gmail account object (from pool or env). */
  activeCreatorAccount() {
    if (this._currentCreatorAccount) return this._currentCreatorAccount;
    const fromPool = gmailPoolLib.getActiveAccount();
    if (fromPool) return fromPool;
    const envEmail = (process.env.CREATOR_GMAIL || "").trim();
    if (!envEmail) return null;
    return { id: gmailPoolLib.safeId(envEmail), email: envEmail, tokenFile: "gmail-creator-token.json" };
  }

  /** The ONE Gmail every account is currently created with (active pool account or CREATOR_GMAIL in .env). */
  creatorGmail() {
    const acc = gmailPoolLib.getActiveAccount();
    if (acc && acc.email) return acc.email;
    return (process.env.CREATOR_GMAIL || "").trim();
  }

  /** Countries this run (or the next one) uses, in priority order. */
  selectedCountries() {
    return this.countries || parseCountryList(process.env.VPN_COUNTRIES);
  }

  /**
   * Available locations on disk, grouped by country (for the webpage).
   * All seven Muse-available countries are listed, in priority order,
   * even when a country has no .ovpn files yet (count 0 — the
   * webpage shows it disabled).
   */
  vpnCountrySummary() {
    const all = readLocations(this.ovpnDir(), DEFAULT_COUNTRIES);
    const counts = new Map(groupByCountry(all).map((g) => [g.code, g.count]));
    return DEFAULT_COUNTRIES.map((code) => ({
      code,
      name: COUNTRY_NAMES[code] || code.toUpperCase(),
      count: counts.get(code) || 0,
    }));
  }

  log(msg) {
    const clean = logger.redactSecrets(String(msg));
    const line = { t: new Date().toISOString(), msg: clean };
    this.logLines.push(line);
    if (this.logLines.length > MAX_LOG_LINES) this.logLines.shift();
    logger.writeLog(clean, { ts: line.t });
    console.log("[creator] " + clean);
  }

  isStopped() {
    return this.stopped;
  }

  /**
   * The OTP provider the engine calls. `inbox` is "creator" (the
   * creation Gmail — your-creation@gmail.com; signup OTPs arrive in
   * its own inbox) or "otp" (the domain mail — the email-change
   * confirmation code). For @hminbox.bond mails the code is read
   * from HM Inbox (lib/hminbox.js; address must be Shared there);
   * old-domain mails use the Gmail OTP inbox
   * (your-otp-inbox@gmail.com) when connected. Otherwise wait for
   * a code typed on the webpage (pendingOtp). Throws on
   * stop/timeout.
   */
  async otpProvider({ inbox, address, after, purpose }) {
    if (this.isStopped()) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      throw err;
    }
    // Domain mails live on HM Inbox (hminbox.bond) since 12 Dec
    // 2026: the email-change code is read from HM Inbox's
    // Firestore, no Gmail token needed. The address must be
    // created AND Shared on hminbox.bond/mails or the read is
    // denied. Old-domain mails keep the Gmail OTP inbox path
    // below; HM_INBOX_OTP=off forces that fallback too.
    if (inbox === "otp" && /@atomicmail\.io$/i.test(String(address || ""))) {
      this.log("Fetching OTP from AtomicMail (" + address + ") …");
      return atomicMailLib.fetchOtp({
        targetAddress: address,
        timeoutMs: OTP_POLL_MAX_MS,
        isStopped: () => this.isStopped(),
        log: (m) => this.log(m),
      });
    }
    if (inbox === "otp" && hmInboxLib.isHmInboxAddress(address) && hmInboxLib.isEnabled()) {
      this.log("Fetching OTP from HM Inbox (" + address + ") …");
      return otpLib.waitForOtp(
        (a) => hmInboxLib.findLatestOtp({ address, after: a }),
        after,
        {
          onLog: (m) => this.log(m),
          isStopped: () => this.isStopped(),
          pollEveryMs: parseInt(process.env.OTP_POLL_MS || "1500", 10),
          maxMs: OTP_POLL_MAX_MS,
        }
      );
    }
    const activeAcc = inbox === "creator" ? this.activeCreatorAccount() : null;
    const tokenFile = activeAcc ? activeAcc.tokenFile : undefined;
    const lookupAddress = activeAcc && activeAcc.email ? activeAcc.email : address;
    if (gmailLib.isConnected(inbox, tokenFile)) {
      this.log("Fetching OTP from Gmail (" + inbox + (activeAcc ? ": " + activeAcc.email : "") + ") …");
      return otpLib.waitForOtp(
        (a) => gmailLib.findLatestOtp({
          which: inbox,
          address: lookupAddress,
          after: a,
          tokenFile,
          onLog: (m) => this.log(m),
        }),
        after,
        {
          onLog: (m) => this.log(m),
          isStopped: () => this.isStopped(),
          pollEveryMs: parseInt(process.env.OTP_POLL_MS || "1500", 10),
          maxMs: OTP_POLL_MAX_MS,
        }
      );
    }
    // Manual fallback: the webpage shows an OTP box.
    this.log("Gmail (" + inbox + ") is not connected — waiting for the code to be typed on the webpage (" + purpose + ", " + address + ").");
    return this._waitForManualOtp({ address, purpose });
  }

  _waitForManualOtp({ address, purpose }) {
    if (this.pendingOtp) {
      throw new Error("An OTP is already being waited for — answer it on the webpage first.");
    }
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2, 10);
      const deadlineMs = Date.now() + MANUAL_OTP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (this.pendingOtp && this.pendingOtp.id === id) {
          this.pendingOtp = null;
          reject(new Error("No OTP was typed within " + Math.ceil(MANUAL_OTP_TIMEOUT_MS / 1000) + "s."));
        }
      }, MANUAL_OTP_TIMEOUT_MS);
      this.pendingOtp = {
        id,
        address,
        purpose,
        deadlineMs,
        resolve: (code) => {
          clearTimeout(timer);
          this.pendingOtp = null;
          resolve({ code });
        },
        reject: (err) => {
          clearTimeout(timer);
          this.pendingOtp = null;
          reject(err);
        },
      };
    });
  }

  /** Resolve the pending manual OTP with the code typed on the webpage. Returns false when there is none. */
  provideManualOtp(code) {
    const pending = this.pendingOtp;
    if (!pending) return false;
    const clean = String(code || "").trim();
    if (!/^\d{6}$/.test(clean)) return "bad-code";
    pending.resolve(clean);
    return true;
  }

  /** Cancel a pending manual OTP wait (e.g. when stopping). */
  _cancelPendingOtp() {
    if (this.pendingOtp) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      this.pendingOtp.reject(err);
    }
  }

  async _makeVpn() {
    const ovpnDir = this.ovpnDir();
    const countries = this.selectedCountries();
    const vpn = this._vpnFactory({
      ovpnDir,
      user: process.env.SURFSHARK_USER || process.env.OPENVPN_USER || "",
      pass: process.env.SURFSHARK_PASS || process.env.OPENVPN_PASS || "",
      // Stream the openvpn process output live into the run log
      // (2026-12-01: print every log line).
      onLog: (m) => this.log(m),
    });
    const locations = vpn.locations(countries);
    if (!locations.length) {
      this.log("WARNING: no .ovpn files found for " + countries.join(", ").toUpperCase() + " in " + ovpnDir + " — a waitlist cannot be bypassed until you add them.");
      return { vpn: null, locations: [] };
    }
    const byCountry = groupByCountry(locations)
      .map((g) => g.name + " " + g.count)
      .join(", ");
    this.log("VPN: " + locations.length + " location(s) ready — " + byCountry + ".");
    return { vpn, locations };
  }

  /**
   * Start a batch. `emails` is the mail list from email.txt (the
   * server reads the file and passes it in) — the TARGET mails: each
   * account is created with the creation Gmail (CREATOR_GMAIL) and
   * then Settings is opened, so the mail can be changed to the next
   * mail in this list (Hanzla does the change himself for now).
   * `countries` (optional) is the list of country codes this run may
   * use, in priority order (US first by default). `gapMinMs`/`gapMaxMs`
   * (optional) override the gap for this run in milliseconds — 0/0
   * means no gap at all; omitted means the .env CREATE_GAP_MIN/MAX_MS
   * values. `headed` (optional) shows the browser window in slow
   * motion; it is on when true OR CREATOR_HEADED=1 in .env.
   * Fire-and-forget: the server calls this without awaiting; progress
   * lives in getStatus(). Returns false when a run is already going
   * or the mail list is empty.
   */
  start({ emails, countries, gapMinMs, gapMaxMs, headed }) {
    if (this.running) return false;
    if (!Array.isArray(emails) || !emails.length) return false;
    if (!this.creatorGmail()) {
      this.log("CREATOR_GMAIL is not set — set the creation Gmail in .env before starting a run.");
      return false;
    }
    this.running = true;
    this.stopped = false;
    this.paused = false;
    if (this.pendingPause) {
      const { resolve } = this.pendingPause;
      this.pendingPause = null;
      resolve("replaced");
    }
    this.workingLocation = null;
    this.failedLocations = new Set();
    this.countries = countries && countries.length ? parseCountryList(countries) : null;
    // Headed (visible browser): the form checkbox OR the .env
    // CREATOR_HEADED=1 fallback — either one opts in.
    this.headed = headed === true || creator.isHeadedEnv();
    // Per-batch gap override (ms). Undefined = fall back to the .env
    // CREATE_GAP_MIN/MAX_MS values. 0/0 = no gap at all.
    this.gapMinMs = gapMinMs;
    this.gapMaxMs = gapMaxMs;
    this._runPromise = this._run({ emails }).finally(() => {
      this.running = false;
      this.current = null;
    });
    return true;
  }

  async _run({ emails }) {
    // Idempotent re-runs: a mail that already has a "created" row in
    // results.json is skipped — only the mails still missing are
    // attempted. (A mail that failed before is re-tried: its row
    // says failed, not created.)
    const created = new Set(
      resultsLib.loadResults()
        .filter((r) => r.status === "created")
        .map((r) => String(r.domainMail || r.gmail || "").toLowerCase())
    );
    const skipped = emails.filter((m) => created.has(String(m).toLowerCase()));
    const todo = emails.filter((m) => !created.has(String(m).toLowerCase()));
    const total = todo.length;
    const poolSummary = gmailPoolLib.getSummary();
    let gmail = this.creatorGmail();
    const summary = []; // one row per attempted account, for the end-of-run summary
    this.log(
      "=== RUN START === " + total + " mail(s) from email.txt" +
        (skipped.length ? " (" + skipped.length + " already created — skipping)" : "") +
        " (" + Math.max(1, poolSummary.total) + " main Gmail(s) in pool; starting with " + gmail + ")."
    );
    if (skipped.length) {
      for (const mail of skipped) this.log("Skipping " + mail + " — already created.");
    }
    const { vpn, locations } = await this._makeVpn();
    this._vpn = vpn;
    let switchRetriesForMail = 0;
    let finishRetriesForMail = 0;
    let lastMailIndex = -1;
    const stuckGmails = new Set(); // Gmails still attached to an unfinished account in this run
    try {
      for (let i = 0; i < total; i++) {
        const domainMail = todo[i];
        if (i !== lastMailIndex) {
          switchRetriesForMail = 0;
          finishRetriesForMail = 0;
          lastMailIndex = i;
        }
        if (this.isStopped()) {
          this.log("Stopped before account " + (i + 1) + ".");
          break;
        }
        if (this.paused) {
          await this.waitForResume("Batch paused by user");
          if (this.stopped) break;
        }

        // Select the best available main Gmail account from the pool.
        let acc = gmailPoolLib.nextAvailableAccount({ excludeIds: [...stuckGmails] });
        if (!acc && stuckGmails.size > 0) {
          const poolState = gmailPoolLib.getSummary();
          if (poolState.total > 0) {
            const res = await this.waitForResume(
              "Previous main Gmail(s) are still attached to an unfinished account (old email not removed) — remove the old Gmail manually or add/connect another Gmail, then click Resume."
            );
            if (res === "stopped" || this.isStopped()) break;
            stuckGmails.clear();
            acc = gmailPoolLib.nextAvailableAccount() || gmailPoolLib.getActiveAccount();
          }
        }
        if (!acc) {
          const anyEnv = (process.env.CREATOR_GMAIL || "").trim();
          const poolState = gmailPoolLib.getSummary();
          if (poolState.total > 0) {
            const res = await this.waitForResume("All main Gmail account(s) are on cooldown or disabled — add another Gmail, clear cooldown, or wait and click Resume.");
            if (res === "stopped" || this.isStopped()) break;
            acc = gmailPoolLib.nextAvailableAccount() || gmailPoolLib.getActiveAccount();
          } else if (anyEnv) {
            acc = { id: gmailPoolLib.safeId(anyEnv), email: anyEnv, tokenFile: "gmail-creator-token.json" };
          }
        }
        this._currentCreatorAccount = acc;
        gmail = (acc && acc.email) || this.creatorGmail();

        this.current = { index: i + 1, total, gmail: domainMail, signupGmail: gmail, step: "creating" };
        const accountStartedAt = Date.now();
        this.log("— Account " + (i + 1) + "/" + total + " (" + domainMail + ", created with " + gmail + ") —");
        let row;
        const nextPool = invitePoolLib.nextAvailableCode();
        const poolTotal = invitePoolLib.getSummary().total;
        // Never fall back to a stale initialInviteCode once the pool
        // has codes and all of them are exhausted.
        const activeRedeemCode = (nextPool && nextPool.code) || (poolTotal === 0 ? this.initialInviteCode : "") || "";
        if (activeRedeemCode) {
          const rem = nextPool ? invitePoolLib.remainingFor(nextPool) : null;
          this.log("Using invite code: " + activeRedeemCode + (rem !== null ? " (" + rem + " left)" : " (auto-detect)"));
        }
        try {
          let detectedSaved = false;
          row = await this._createFn({
            gmail,
            domainMail,
            vpn,
            vpnLocations: locations,
            preferredLocation: this.workingLocation,
            failedLocations: this.failedLocations,
            otpProvider: (args) => this.otpProvider(args),
            onLog: (m) => this.log(m),
            isStopped: () => this.isStopped(),
            headed: this.headed,
            cardInfo: this.cardInfo,
            accountIndex: i + 1,
            captureSteps: i < 2, // save visual screenshot at every milestone for the first 2 accounts
            redeemCode: activeRedeemCode,
            getNextCode: (triedSet) => {
              const next = invitePoolLib.nextAvailableCode(triedSet);
              return next ? next.code : null;
            },
            onCodeExhausted: (code, reason) => {
              invitePoolLib.markCodeExhausted(code, reason);
              this.log("Marked invite code " + code + " exhausted (" + reason + ").");
            },
            onCodeDetected: (stats) => {
              if (!stats || !stats.code) return;
              invitePoolLib.addCode({
                code: stats.code,
                inviteLink: stats.inviteLink || "",
                maxUses: stats.max ?? null,
                remaining: stats.remaining ?? null,
                used: stats.used ?? 0,
                priority: 10,
                sourceEmail: domainMail,
                note: "Auto-extracted from new account",
              });
              invitePoolLib.updateCodeStats(stats.code, {
                remaining: stats.remaining,
                maxUses: stats.max,
                used: stats.used,
                exhausted: stats.exhausted,
              });
              detectedSaved = true;
            },
            waitForResume: (reason) => this.waitForResume(reason),
          });
          if (row && row.redeemCodeUsed) {
            const updated = invitePoolLib.markCodeUsed(row.redeemCodeUsed);
            if (updated) {
              const rem = invitePoolLib.remainingFor(updated);
              if (rem === null) {
                this.log("Invite " + updated.code + " used (" + updated.used + " used — auto-detect mode).");
              } else {
                this.log(
                  "Invite " + updated.code + " used (" + updated.used + "/" + (updated.maxUses ?? "?") +
                  (rem === 0 ? " — EXHAUSTED, rotating to next!" : ", " + rem + " left)")
                );
              }
            }
          }
          if (row && row.inviteCode) {
            if (!detectedSaved) {
              invitePoolLib.addCode({
                code: row.inviteCode,
                inviteLink: row.inviteLink || "",
                maxUses: null,
                priority: 10,
                sourceEmail: domainMail,
                note: "Auto-extracted from new account",
              });
            }
            const nxt = invitePoolLib.nextAvailableCode();
            this.initialInviteCode = nxt ? nxt.code : row.inviteCode;
            this.log("Added new invite code to pool (auto-detect): " + row.inviteCode + (row.inviteLink ? " | " + row.inviteLink : "") + (nxt ? " | Next active: " + nxt.code : ""));
          }
          if (row.vpnLocation) {
            const found = locations.find((l) => l.id === row.vpnLocation);
            if (found) this.workingLocation = found;
          }
          // The working city failed later in this account's bypass:
          // drop it so the next account does not try it again.
          if (this.workingLocation && this.failedLocations.has(this.workingLocation.id)) {
            this.log("Working location " + this.workingLocation.id + " failed — dropping it for the rest of the run.");
            this.workingLocation = null;
          }
        } catch (err) {
          if (creator.isStoppedError(err) || (err && err.code === "STOPPED")) {
            this.log("Stopped during account " + (i + 1) + ".");
            const stoppedRow = {
              gmail: domainMail,
              domainMail,
              signupGmail: gmail,
              createdAt: null,
              accessedAt: null,
              status: "stopped",
              error: "Stopped by admin.",
              vpnLocation: "",
            };
            resultsLib.appendResult(stoppedRow);
            summary.push(stoppedRow);
            break;
          }
          this.log("FAILED account " + (i + 1) + "/" + total + ": " + err.message);
          row = {
            gmail: domainMail,
            domainMail,
            signupGmail: gmail,
            createdAt: null,
            accessedAt: null,
            status: "failed",
            error: String(err.message || err).slice(0, 300),
            vpnLocation: "",
          };
          if (err && err.code) row._errCode = err.code;
        }
        const errCode = row && row._errCode;
        if (row && "_errCode" in row) delete row._errCode;
        resultsLib.appendResult(row);
        summary.push(row);
        const tookS = Math.round((Date.now() - accountStartedAt) / 100) / 10;
        this.log(
          "Result account " + (i + 1) + "/" + total + ": " + row.status + " (" + tookS + "s)" +
            (row.createdAt ? " (created " + row.createdAt + ")" : "") +
            (row.error ? " — " + row.error : "")
        );

        const errMsg = String((row && row.error) || "");
        const isSameMail = String(domainMail || "").toLowerCase() === String(gmail || "").toLowerCase();
        const maxSwitches = Math.max(1, gmailPoolLib.getSummary().total);
        const altCandidate = gmailPoolLib.isAutoSwitch() && acc && acc.id
          ? gmailPoolLib.nextAvailableAccount({ excludeIds: [acc.id, ...stuckGmails] })
          : null;
        const plan = decision.decideNextAction({
          row,
          errCode,
          errMsg,
          isSameMail,
          isStopped: this.isStopped(),
          finishRetries: finishRetriesForMail,
          maxFinishRetries: this.maxFinishRetries,
          hasHealthyAltGmail: Boolean(altCandidate),
          switchRetries: switchRetriesForMail,
          maxSwitches,
        });
        this.log("[DECISION] " + plan.action + " — " + plan.reason);

        if (plan.action === "NEXT_ACCOUNT") {
          const savedRow = resultsLib.loadResults().slice(-1)[0];
          const resolved = resultsLib.markPriorRowsResolved(domainMail, savedRow && savedRow.finishedAt);
          if (resolved > 0) {
            this.log("[AUTO-MARK] Marked " + resolved + " older incomplete row(s) for " + domainMail + " as Superseded (account is complete).");
          }
          if (acc && acc.id) {
            stuckGmails.delete(acc.id.toLowerCase());
            gmailPoolLib.markSuccess(acc.id);
            if (gmailPoolLib.isRotatePerAccount()) {
              const rotated = gmailPoolLib.rotateAfterAccount(acc.id, { excludeIds: [...stuckGmails] });
              if (rotated) {
                this._currentCreatorAccount = rotated;
                this.log("[ROTATE] Rotated main Gmail (LRU) -> " + rotated.email + " for next account.");
              }
            }
          }
        } else if (plan.action === "AUTO_FINISH_RETRY") {
          finishRetriesForMail++;
          const okWait = await creator.sleepInterruptible(2000, () => this.isStopped());
          if (!okWait) {
            this.log("Stopped during auto-finish retry wait.");
            break;
          }
          i--;
          continue;
        } else if (plan.action === "PAUSE_STUCK") {
          if (this.isStopped()) break;
          this.log(
            "STUCK ACCOUNT: " + domainMail + " (" + row.status + ") could not finish after " +
            this.maxFinishRetries + " auto-retry attempt(s) — pausing so the next account does not start prematurely."
          );
          if (acc && acc.id) stuckGmails.add(acc.id.toLowerCase());
          const res = await this.waitForResume(
            "Account " + (i + 1) + "/" + total + " (" + domainMail + ") is still attached to " + gmail +
            " (" + row.status + ") after " + this.maxFinishRetries + " auto-retries — finish/remove it or click Resume to continue."
          );
          if (res === "stopped" || this.isStopped()) break;
          if (acc && acc.id) stuckGmails.delete(acc.id.toLowerCase());
          finishRetriesForMail = 0;
        } else if (plan.action === "COOLDOWN_AND_SWITCH") {
          if (acc && acc.id) {
            const cdReason = plan.kind === "oauth_invalid" ? "OAuth invalid — reconnect in Gmail & OTP tab" : errMsg;
            gmailPoolLib.markCooldown(acc.id, plan.cooldownMs, cdReason);
          }
          // When Meta rejects registration (403 / cant_create), the VPN exit IP
          // itself may be flagged — rotate away from the current VPN location too
          // (including on Account 1 before workingLocation has been saved).
          if (plan.kind === "cant_create") {
            const activeVpnLoc = (this.workingLocation && this.workingLocation.id)
              || (vpn && typeof vpn.currentLocation === "function" && vpn.currentLocation() && vpn.currentLocation().id)
              || "";
            if (activeVpnLoc) {
              const hasAltLoc = locations.some((l) => l && l.id && l.id !== activeVpnLoc && !this.failedLocations.has(l.id));
              if (hasAltLoc) {
                this.failedLocations.add(activeVpnLoc);
                this.log("VPN: rotating away from " + activeVpnLoc + " after Meta registration refusal (cant_create).");
              }
            }
            this.workingLocation = null;
          }
          if (altCandidate) {
            gmailPoolLib.setActiveAccount(altCandidate.id);
            this._currentCreatorAccount = altCandidate;
            switchRetriesForMail++;
            this.log(
              "AUTO-SWITCH: " + (acc ? acc.email : gmail) + " (" + plan.kind + ")" +
              " — cooling down " + Math.round(plan.cooldownMs / 60000) + "m and switching to " + altCandidate.email + " (retrying " + domainMail + ")."
            );
            i--;
            continue;
          }
        } else if (plan.action === "COOLDOWN_AND_PAUSE") {
          if (acc && acc.id && plan.cooldownMs > 0) {
            const cdReason =
              plan.kind === "checkpoint"
                ? "Meta human-verification checkpoint"
                : plan.kind === "oauth_invalid"
                  ? "OAuth invalid — reconnect in Gmail & OTP tab"
                  : plan.kind === "meta_slow_down"
                    ? "Meta rate-limit (slow down / 177066345680802)"
                    : errMsg;
            gmailPoolLib.markCooldown(acc.id, plan.cooldownMs, cdReason);
          }
          this.log("AUTO-PAUSE: " + plan.reason);
          if (!this.isStopped()) {
            const pauseText =
              plan.kind === "checkpoint"
                ? "Meta security checkpoint (human verification) hit on " + gmail + " — enable VPN or handle it manually in a browser, then click Resume (or Stop)."
                : plan.kind === "meta_slow_down"
                  ? "Meta rate-limit (slow down / 177066345680802) on " + gmail + " — rest this account for 1h+ (do NOT retry right away) or switch to another healthy Gmail, then click Resume."
                  : plan.kind === "oauth_invalid"
                    ? "Gmail OAuth token error on " + gmail + " — reconnect it in Gmail & OTP tab, then click Resume."
                    : "Meta OTP issue / rate-limit on " + gmail + " — add or switch to another Gmail account (or wait " + Math.round(plan.cooldownMs / 60000) + "m), then click Resume.";
            const res = await this.waitForResume(pauseText);
            if (res === "stopped" || this.isStopped()) break;
            i--;
            continue;
          }
        }
        // Gap before the next account. No gap after the last account.
        // 0 = no gap: the next account starts straight away. A Stop
        // during the gap ends the run.
        if (i < total - 1 && !this.isStopped()) {
          const gapMin = this.gapMinMs ?? CREATE_GAP_MIN_MS;
          const gapMax = this.gapMaxMs ?? CREATE_GAP_MAX_MS;
          const gap = randomGapMs(gapMin, gapMax);
          if (gap > 0) {
            this.log("Waiting " + Math.round(gap / 1000) + "s before the next account …");
            const waited = await creator.sleepInterruptible(gap, () => this.isStopped());
            if (!waited) {
              this.log("Stopped during the gap.");
              break;
            }
          } else {
            this.log("No gap — moving straight to the next account.");
          }
        }
      }
    } finally {
      this._currentCreatorAccount = null;
      if (this._vpn) {
        await this._vpn.disconnect().catch(() => {});
        this._vpn = null;
        this.log("VPN disconnected.");
      }
      // End-of-run summary (2026-12-01: print the whole run's logs) — every
      // account's outcome plus the totals, so the terminal shows the
      // whole run at a glance instead of only the last account.
      if (summary.length || skipped.length) {
        const createdCount = summary.filter((r) => r.status === "created").length;
        const needsChange = summary.filter((r) => r.status === "created_needs_email_change").length;
        const failed = summary.filter((r) => r.status === "failed").length;
        const stopped = summary.filter((r) => r.status === "stopped").length;
        this.log("— Run summary —");
        summary.forEach((r, idx) => {
          const reason = r.error ? " — " + String(r.error).slice(0, 120) : "";
          this.log("Account " + (idx + 1) + "/" + summary.length + ": " + r.status + reason);
        });
        this.log(
          "Total: " + createdCount + " created" +
            (needsChange ? ", " + needsChange + " created — email change pending" : "") +
            ", " + failed + " failed" +
            (stopped ? ", " + stopped + " stopped" : "") +
            (skipped.length ? ", " + skipped.length + " skipped (already created)" : "") + "."
        );
      }
      this.log("Run finished.");
    }
  }

  /**
   * Drop the VPN tunnel right now (the Ctrl+C handler in server.js).
   * Safe when no tunnel is up; the run's own finally also
   * disconnects, which is a no-op afterwards.
   */
  async disconnectVpn() {
    if (!this._vpn) return;
    await this._vpn.disconnect().catch(() => {});
    this._vpn = null;
  }

  /** Stop the run: the engine stops at its next check (~1s), the gap ends, the browser closes, the VPN drops. */
  async stop() {
    if (!this.running) return false;
    this.stopped = true;
    this._cancelPendingOtp();
    if (this.pendingPause) {
      const { resolve } = this.pendingPause;
      this.pendingPause = null;
      resolve("stopped");
    }
    if (this._runPromise) await this._runPromise.catch(() => {});
    return true;
  }

  /**
   * The email.txt list as the dashboard shows it: how many mails
   * the file holds, how many already have a "created" row (skipped
   * on a re-run), and how many are still to do. Never throws — a
   * missing/empty file reports { available: false, error } so the
   * dashboard can say so instead of breaking /api/status.
   */
  emailListStatus() {
    try {
      const emails = emailListLib.readEmailList();
      const created = new Set(
        resultsLib.loadResults()
          .filter((r) => r.status === "created")
          .map((r) => String(r.domainMail || r.gmail || "").toLowerCase())
      );
      const done = emails.filter((m) => created.has(m)).length;
      return { available: true, total: emails.length, created: done, remaining: emails.length - done, error: "" };
    } catch (err) {
      return { available: false, total: 0, created: 0, remaining: 0, error: err.message };
    }
  }

  pause() {
    if (!this.running || this.pendingPause) return false;
    this.paused = true;
    this.log("Pause requested — will pause before the next account (or click Resume).");
    return true;
  }

  waitForResume(reason) {
    if (this.pendingPause) {
      const { resolve } = this.pendingPause;
      this.pendingPause = null;
      resolve("replaced");
    }
    this.paused = true;
    this.log("Paused: " + reason + " — click Resume on the dashboard when ready.");
    return new Promise((resolve) => {
      this.pendingPause = { reason, resolve };
    });
  }

  resume() {
    this.paused = false;
    if (this.pendingPause) {
      const { resolve } = this.pendingPause;
      this.pendingPause = null;
      this.log("Resumed by user.");
      resolve();
      return true;
    }
    return true;
  }

  getStatus() {
    const results = resultsLib.loadResults();
    const gmailPool = gmailPoolLib.getSummary();
    const activeAcc = gmailPool.items.find((a) => a.isActive) || gmailPool.items[0] || null;
    const creatorConnected = activeAcc ? Boolean(activeAcc.connected) : gmailLib.isConnected("creator");
    const { createdCount, pendingChangeCount, failedCount, stoppedCount } = resultsLib.summarizeResults(results);
    return {
      running: this.running,
      stopped: this.stopped,
      paused: Boolean(this.paused || this.pendingPause),
      current: this.current,
      log: this.logLines.slice(-MAX_LOG_LINES), // the full retained log — never just the last 80 (2026-12-01: print every log line)
      resultsCount: results.length,
      createdCount,
      pendingChangeCount,
      failedCount,
      stoppedCount,
      workingLocation: this.workingLocation ? this.workingLocation.id : null,
      failedLocations: [...this.failedLocations],
      selectedCountries: this.selectedCountries(),
      vpnCountries: this.vpnCountrySummary(),
      pendingOtp: this.pendingOtp
        ? { address: this.pendingOtp.address, purpose: this.pendingOtp.purpose, deadlineMs: this.pendingOtp.deadlineMs }
        : null,
      pendingPause: this.pendingPause ? { reason: this.pendingPause.reason } : null,
      atomicMailConnected: atomicMailLib.isConnected(),
      atomicMail: atomicMailLib.getStatus(),
      hasCardInfo: Boolean(this.cardInfo && this.cardInfo.number),
      cardLast4: cardStore.publicCardMeta(this.cardInfo).last4,
      initialInviteCode: (invitePoolLib.nextAvailableCode() || {}).code || this.initialInviteCode || "",
      invitePool: invitePoolLib.getSummary(),
      gmailPool,
      gmailConnected: { creator: creatorConnected, otp: gmailLib.isConnected("otp") },
      // Domain-mail OTPs come from HM Inbox (hminbox.bond) — no
      // Gmail token. enabled=false only when HM_INBOX_OTP=off.
      hmInbox: { domain: hmInboxLib.HM_INBOX_DOMAIN, enabled: hmInboxLib.isEnabled() },
      // The creation Gmail (.env CREATOR_GMAIL) and the legacy OTP
      // inbox (.env FORWARD_GMAIL, old-domain mails only — HM
      // Inbox mails need no Gmail); see the cards in the
      // dashboard. The
      // creation Gmail IS the signup identity: every account signs
      // up with it (signup with a variant does not work).
      creatorGmail: this.creatorGmail(),
      otpInbox: process.env.FORWARD_GMAIL || "",
      emailList: this.emailListStatus(),
      headed: Boolean(this.headed),
      results,
    };
  }
}

module.exports = { Runner, randomGapMs, CREATE_GAP_MIN_MS, CREATE_GAP_MAX_MS, MANUAL_OTP_TIMEOUT_MS, OTP_POLL_MAX_MS };
