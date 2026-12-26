"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { parseOvpnFilename, listLocations } = require("../lib/vpn");
const { extractCodeFromBody, extractAllCodesFromBody, pickFreshCode } = require("../lib/atomicmail");
const { extractInviteCode, extractInviteLink, extractRemainingUses, isInviteExhaustedError, isInviteRedeemConfirmed, isPromoOverlayText, handleInviteAndRedeem, detectAddEmailBlockReason, attachPageDiagnostics } = require("../lib/creator");
const { toCsv, saveResults, appendResult, updateResult } = require("../lib/results");
const { generateDotVariants } = require("../lib/emaillist");
const invitePool = require("../lib/invitepool");

test("parseOvpnFilename: supports ProtonVPN and VPNBook in addition to Surfshark", () => {
  assert.deepEqual(parseOvpnFilename("us-free-128.protonvpn.udp.ovpn"), { id: "us-free-128", label: "US FREE 128" });
  assert.deepEqual(parseOvpnFilename("us-free-17.protonvpn.udp.ovpn"), { id: "us-free-17", label: "US FREE 17" });
  assert.deepEqual(parseOvpnFilename("us-ny-01.protonvpn.net.tcp.ovpn"), { id: "us-ny-01", label: "US NY 01" });
  assert.deepEqual(parseOvpnFilename("vpnbook-us1-udp53.ovpn"), { id: "us-vb1", label: "US VB1" });
  assert.deepEqual(parseOvpnFilename("vpnbook-ca1-tcp443.ovpn"), { id: "ca-vb1", label: "CA VB1" });
  assert.equal(parseOvpnFilename("random-file.ovpn"), null);

  const locs = listLocations(["us-free-128.protonvpn.udp.ovpn", "us-free-17.protonvpn.udp.ovpn", "vpnbook-us1-udp53.ovpn"], ["us"]);
  assert.equal(locs.length, 3);
  assert.ok(locs.every((l) => l.country === "us"));
});

test("atomicmail.extractCodeFromBody: extracts 6-digit Meta confirmation code", () => {
  const sample = `Hi Hacker,\nWe've received a request to add this email address to your Meta Account. Enter the following confirmation code to continue:\nConfirmation code\n030917\nThanks, The Meta Team`;
  assert.equal(extractCodeFromBody(sample), "030917");
  assert.equal(extractCodeFromBody("Your verification code: 654321"), "654321");
  assert.equal(extractCodeFromBody("No code here"), null);
});

test("creator.extractInviteCode: extracts invite code and excludes redeemed code", () => {
  assert.equal(extractInviteCode("Your invite code: MUSE88X9", "OLD11111"), "MUSE88X9");
  assert.equal(extractInviteCode("Share https://muse.ai/invite/ABCD-1234 with friends", ""), "ABCD-1234");
  assert.equal(extractInviteCode("Your invite code: OLD11111", "OLD11111"), "");
  assert.equal(extractInviteCode("Confirmation code 030917", ""), "");
});

test("results.toCsv: includes headers, inviteCode, redeemCodeUsed, and escapes commas", () => {
  const csv = toCsv([
    {
      gmail: "y.ourname@atomicmail.io",
      domainMail: "y.ourname@atomicmail.io",
      signupGmail: "signup@gmail.com",
      status: "created",
      inviteCode: "MUSE99",
      redeemCodeUsed: "MUSE01",
      createdAt: "2026-12-25T10:00:00.000Z",
      accessedAt: "2026-12-25T10:01:00.000Z",
      vpnLocation: "us-free-128",
      error: "a, b",
      finishedAt: "2026-12-25T10:02:00.000Z",
    },
  ]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /inviteCode,inviteLink,redeemCodeUsed/);
  assert.match(lines[1], /MUSE99,,MUSE01/);
  assert.match(lines[1], /"a, b"/);
});

test("server API: /api/ovpn/upload handles >64KB payload, /api/ovpn lists & deletes, /api/emails saves & lists", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-upgrade-"));
  process.env.OVPN_DIR = path.join(tmpDir, "ovpn");
  process.env.CREATOR_EMAIL_LIST_FILE = path.join(tmpDir, "email.txt");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  delete require.cache[require.resolve("../lib/emaillist")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];
  delete require.cache[require.resolve("../server")];
  const { server } = require("../server");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Upload 10 files totaling > 100KB (previously failed at 64KB cap!)
    const bigContent = "# ovpn\n" + "A".repeat(12000);
    const files = Array.from({ length: 10 }, (_, i) => ({
      name: `us-free-${i + 1}.protonvpn.udp.ovpn`,
      content: bigContent,
    }));
    const up = await fetch(`${base}/api/ovpn/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files }),
    });
    assert.equal(up.status, 200);
    const upData = await up.json();
    assert.equal(upData.saved, 10);
    assert.equal(upData.locationsCount, 10);

    const list = await (await fetch(`${base}/api/ovpn`)).json();
    assert.equal(list.files.length, 10);

    const del = await fetch(`${base}/api/ovpn?name=us-free-1.protonvpn.udp.ovpn`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const listAfter = await (await fetch(`${base}/api/ovpn`)).json();
    assert.equal(listAfter.files.length, 9);

    const emSave = await fetch(`${base}/api/emails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "y.ourname@atomicmail.io\ny.ourname@atomicmail.io\nyourna.me@atomicmail.io" }),
    });
    assert.equal(emSave.status, 200);
    assert.equal((await emSave.json()).total, 2);

    const emGet = await (await fetch(`${base}/api/emails`)).json();
    assert.equal(emGet.total, 2);
    assert.equal(emGet.items[0].status, "pending");

    const csvRes = await fetch(`${base}/api/results.csv`);
    assert.equal(csvRes.status, 200);
    assert.match(await csvRes.text(), /gmail,domainMail,signupGmail,status,tag,inviteCode,inviteLink,redeemCodeUsed,note/);

    // Built-in dot-trick generator
    const variants = generateDotVariants("yourname@atomicmail.io", 50);
    assert.equal(variants.length, 50);
    assert.equal(new Set(variants).size, 50);
    assert.ok(variants.every((v) => v.endsWith("@atomicmail.io")));

    const genRes = await fetch(`${base}/api/emails/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseEmail: "yourname@atomicmail.io", count: 10, mode: "replace" }),
    });
    assert.equal(genRes.status, 200);
    assert.equal((await genRes.json()).total, 10);

    // Readiness checklist
    const ready = await (await fetch(`${base}/api/readiness`)).json();
    assert.ok(Array.isArray(ready.checks) && ready.checks.length >= 5);

    // Pending emails download
    const pendingTxt = await (await fetch(`${base}/api/emails/pending.txt`)).text();
    assert.equal(pendingTxt.trim().split("\n").length, 10);

    // Clear failed keeps created AND stopped rows
    saveResults([
      { gmail: "a@atomicmail.io", domainMail: "a@atomicmail.io", status: "created" },
      { gmail: "b@atomicmail.io", domainMail: "b@atomicmail.io", status: "failed" },
      { gmail: "c@atomicmail.io", domainMail: "c@atomicmail.io", status: "stopped" },
    ], process.env.CREATOR_RESULTS_FILE);
    const cf = await (await fetch(`${base}/api/results/clear-failed`, { method: "POST" })).json();
    assert.equal(cf.removed, 1);
    assert.equal(cf.remaining, 2);

    // Clear log
    const lc = await fetch(`${base}/api/log/clear`, { method: "POST" });
    assert.equal(lc.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("invitepool: prioritizes 10-use legacy code, auto-rotates at limit, and falls back to 3-use codes", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "muse-pool-")), "pool.json");
  invitePool.addCode({ code: "STD3USE", maxUses: 3, priority: 10, sourceEmail: "new1@atomicmail.io" }, tmpFile);
  invitePool.addCode({ code: "LEGACY10", maxUses: 10, priority: 100, sourceEmail: "old30b@gmail.com" }, tmpFile);

  // Highest priority code MUST be picked first!
  assert.equal(invitePool.nextAvailableCode(tmpFile).code, "LEGACY10");

  // Consume all 10 referrals on LEGACY10
  for (let i = 0; i < 10; i++) {
    const updated = invitePool.markCodeUsed("LEGACY10", tmpFile);
    assert.equal(updated.used, i + 1);
  }
  const summaryAfter10 = invitePool.getSummary(tmpFile);
  assert.equal(summaryAfter10.nextCode, "STD3USE", "should automatically rotate to 3-use code after 10 referrals");
  assert.equal(summaryAfter10.totalRemainingUses, 3);

  // Exhaust STD3USE manually
  invitePool.markCodeExhausted("STD3USE", "limit hit", tmpFile);
  assert.equal(invitePool.nextAvailableCode(tmpFile), null);
  assert.equal(invitePool.getSummary(tmpFile).totalRemainingUses, 0);
});

test("auto-detect referrals: extractRemainingUses, isInviteExhaustedError, and zero-hardcode pool auto mode", () => {
  assert.deepEqual(extractRemainingUses("You have 7 of 10 referrals remaining"), { remaining: 7, max: 10, used: 3, exhausted: false });
  assert.deepEqual(extractRemainingUses("2 invites left!"), { remaining: 2, max: null, used: null, exhausted: false });
  assert.deepEqual(extractRemainingUses("3/3 used"), { remaining: 0, max: 3, used: 3, exhausted: true });
  assert.deepEqual(extractRemainingUses("No invites left"), { remaining: 0, max: null, used: null, exhausted: true });
  assert.equal(extractRemainingUses("Share with friends!").remaining, null);

  assert.equal(isInviteExhaustedError("Sorry, invite limit reached."), true);
  assert.equal(isInviteExhaustedError("This code has expired"), true);
  assert.equal(isInviteExhaustedError("Success! 1B tokens added."), false);

  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "muse-auto-pool-")), "pool.json");
  // Add with NO hardcoded limit (auto mode)
  const autoEntry = invitePool.addCode({ code: "AUTOCODE1", priority: 50 }, tmpFile);
  assert.equal(autoEntry.maxUses, null);
  assert.equal(autoEntry.remaining, null);
  assert.equal(invitePool.getSummary(tmpFile).autoCount, 1);

  // Live detection updates exact remaining count
  invitePool.updateCodeStats("AUTOCODE1", { remaining: 2, maxUses: 10, used: 8 }, tmpFile);
  assert.equal(invitePool.remainingFor(invitePool.nextAvailableCode(tmpFile)), 2);

  // Exclude set skips rejected code seamlessly
  invitePool.addCode({ code: "AUTOCODE2", priority: 10 }, tmpFile);
  assert.equal(invitePool.nextAvailableCode(tmpFile, new Set(["AUTOCODE1"])).code, "AUTOCODE2");

  // Auto-exhausts when remaining drops to 0
  invitePool.markCodeUsed("AUTOCODE1", tmpFile);
  invitePool.markCodeUsed("AUTOCODE1", tmpFile);
  assert.equal(invitePool.nextAvailableCode(tmpFile).code, "AUTOCODE2");
});

test("detectAddEmailBlockReason: catches Meta block/error messages cleanly", () => {
  assert.match(
    detectAddEmailBlockReason("This email is already in use by another account.", "x@atomicmail.io"),
    /already in use/i
  );
  assert.match(
    detectAddEmailBlockReason("Please try again with a different email address or phone number.", "x@atomicmail.io"),
    /rejected|already in use/i
  );
  assert.match(
    detectAddEmailBlockReason("You can't add more email addresses right now.", "x@atomicmail.io"),
    /Meta blocked adding email/i
  );
  assert.match(
    detectAddEmailBlockReason("Too many attempts. Try again later.", "x@atomicmail.io"),
    /Meta blocked adding email/i
  );
  assert.match(
    detectAddEmailBlockReason("Enter your password to continue.", "x@atomicmail.io"),
    /password/i
  );
  assert.match(
    detectAddEmailBlockReason("Something went wrong. Please try again.", "x@atomicmail.io"),
    /Meta error after Next/i
  );
  assert.equal(detectAddEmailBlockReason("Enter email address", "x@atomicmail.io"), "");
});

test("runner: guards against reusing a stuck Gmail after created_needs_removal and wires invite-pool callbacks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-stuck-guard-"));
  const savedPool = process.env.CREATOR_GMAIL_POOL_FILE;
  const savedInvite = process.env.CREATOR_INVITE_POOL_FILE;
  const savedResults = process.env.CREATOR_RESULTS_FILE;
  const savedGmail = process.env.CREATOR_GMAIL;
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_INVITE_POOL_FILE = path.join(tmpDir, "invite-pool.json");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_GMAIL = "main1@gmail.com";

  delete require.cache[require.resolve("../lib/gmailpool")];
  delete require.cache[require.resolve("../lib/invitepool")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];

  const invPool = require("../lib/invitepool");
  invPool.addCode({ code: "CODE1", priority: 20 });
  invPool.addCode({ code: "CODE2", priority: 10 });

  const { Runner } = require("../lib/runner");
  const seen = [];
  const runner = new Runner({
    maxFinishRetries: 0,
    createFn: async (opts) => {
      seen.push(opts);
      assert.equal(typeof opts.getNextCode, "function", "getNextCode must be wired");
      assert.equal(typeof opts.onCodeExhausted, "function", "onCodeExhausted must be wired");
      assert.equal(typeof opts.onCodeDetected, "function", "onCodeDetected must be wired");
      if (seen.length === 1) {
        opts.onCodeExhausted("CODE1", "limit hit");
        assert.equal(opts.getNextCode(new Set(["CODE1"])), "CODE2");
        opts.onCodeDetected({ code: "NEWCODE9", remaining: 3, max: 3, used: 0, exhausted: false });
        return {
          gmail: opts.domainMail,
          domainMail: opts.domainMail,
          signupGmail: opts.gmail,
          createdAt: "2026-12-25T10:00:00.000Z",
          accessedAt: "2026-12-25T10:01:00.000Z",
          status: "created_needs_removal",
          inviteCode: "NEWCODE9",
          error: "Could not open old mail popup",
          vpnLocation: "us-free-10",
        };
      }
      return {
        gmail: opts.domainMail,
        domainMail: opts.domainMail,
        signupGmail: opts.gmail,
        createdAt: "2026-12-25T10:02:00.000Z",
        accessedAt: "2026-12-25T10:03:00.000Z",
        status: "created",
        error: "",
        vpnLocation: "us-free-10",
      };
    },
    vpnFactory: () => ({ locations: () => [], disconnect: async () => {} }),
  });

  try {
    assert.equal(runner.start({ emails: ["a@atomicmail.io", "b@atomicmail.io"], gapMinMs: 0, gapMaxMs: 0 }), true);
    // Wait until the runner pauses on the stuck Gmail after account 1
    const waitDeadline = Date.now() + 3000;
    while (!runner.pendingPause && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(runner.pendingPause, "runner must pause instead of blindly reusing stuck Gmail");
    assert.match(runner.pendingPause.reason, /still attached/i);
    assert.equal(seen.length, 1, "account 2 must NOT start while Gmail is stuck");

    // Verify invite-pool callbacks persisted properly
    const summary = invPool.getSummary();
    const c1 = summary.items.find((i) => i.code === "CODE1");
    const nc = summary.items.find((i) => i.code === "NEWCODE9");
    assert.equal(c1.status, "exhausted");
    assert.equal(nc.remaining, 3);
    assert.equal(nc.maxUses, 3);

    // Resume and let account 2 finish
    runner.resume();
    await runner._runPromise;
    assert.equal(seen.length, 2);
  } finally {
    if (savedPool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = savedPool;
    if (savedInvite === undefined) delete process.env.CREATOR_INVITE_POOL_FILE; else process.env.CREATOR_INVITE_POOL_FILE = savedInvite;
    if (savedResults === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = savedResults;
    if (savedGmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = savedGmail;
  }
});

test("invite link, tightened code extraction, multi-OTP baseline, CSV safety, and exhausted pool guard", () => {
  // 1. Invite link extraction + tightened code extraction
  assert.equal(extractInviteLink("Share https://muse.ai/invite/AbCd-1234 with friends!"), "https://muse.ai/invite/AbCd-1234");
  assert.equal(extractInviteLink("Link: muse.ai/ref/ZZ99AA"), "https://muse.ai/ref/ZZ99AA");
  assert.equal(extractInviteLink("No link here"), "");
  assert.equal(extractInviteCode("Confirmation code: ABCDEF", ""), "");
  assert.equal(extractInviteCode("Your invite code: SCRATCH", ""), "");
  assert.equal(extractInviteCode("Invite code revealed!", ""), "");
  assert.equal(extractInviteCode("Your invite code: MUSE77X", ""), "MUSE77X");

  // 2. AtomicMail multi-code baseline & target preference
  const mailText = "Confirmation code\n111111 for old@atomicmail.io ... Confirmation code\n222222 for new@atomicmail.io";
  assert.deepEqual(extractAllCodesFromBody(mailText), ["111111", "222222"]);
  const picked = pickFreshCode(mailText, new Set(["111111"]), "new@atomicmail.io");
  assert.equal(picked.code, "222222");
  assert.equal(picked.matchedTarget, true);

  // 3. CSV formula injection neutralization + inviteLink column
  const csv = toCsv([{ gmail: "x@atomicmail.io", note: "=CMD|' /C calc'!A0", inviteCode: "M1", inviteLink: "https://muse.ai/invite/M1" }]);
  assert.match(csv, /inviteCode,inviteLink,redeemCodeUsed/);
  assert.match(csv, /,'=CMD/);
  assert.match(csv, /https:\/\/muse\.ai\/invite\/M1/);

  // 4. Custom resultsFile nested directory creation + latest-match updateResult
  const nested = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "muse-nested-")), "sub", "results.json");
  appendResult({ gmail: "dup@atomicmail.io", status: "failed", finishedAt: "2026-12-25T01:00:00.000Z" }, nested);
  appendResult({ gmail: "dup@atomicmail.io", status: "created", finishedAt: "2026-12-25T02:00:00.000Z" }, nested);
  const upd = updateResult({ gmail: "dup@atomicmail.io" }, { tag: "Latest" }, nested);
  assert.equal(upd.finishedAt, "2026-12-25T02:00:00.000Z");

  // 5. Exhausted invite code is NOT silently resurrected by addCode without explicit capacity
  const poolFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "muse-exh-")), "pool.json");
  invitePool.addCode({ code: "EXH1", maxUses: 3 }, poolFile);
  invitePool.markCodeExhausted("EXH1", "full", poolFile);
  const afterReAdd = invitePool.addCode({ code: "EXH1", inviteLink: "https://muse.ai/invite/EXH1", priority: 50 }, poolFile);
  assert.equal(afterReAdd.status, "exhausted");
  assert.equal(afterReAdd.inviteLink, "https://muse.ai/invite/EXH1");
});

test("logger: redacts secrets, persists log lines, and saves debug snapshots safely", async () => {
  const logger = require("../lib/logger");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-logger-"));
  const savedLog = process.env.CREATOR_LOG_FILE;
  const savedDbg = process.env.CREATOR_DEBUG_DIR;
  process.env.CREATOR_LOG_FILE = path.join(tmpDir, "latest.log");
  process.env.CREATOR_DEBUG_DIR = path.join(tmpDir, "debug");
  try {
    // Secret redaction
    const redacted = logger.redactSecrets("refresh_token=abc123 auth_token=wsJwt999 confirmation code 987654 card 4111 1111 1111 1111 ya29.secretToken");
    assert.ok(!redacted.includes("abc123"));
    assert.ok(!redacted.includes("wsJwt999"));
    assert.ok(!redacted.includes("987654"));
    assert.ok(!redacted.includes("4111 1111 1111 1111"));
    assert.ok(!redacted.includes("ya29.secretToken"));

    // Persistent write + read
    logger.writeLog("step ok");
    logger.writeLog("password=mySuperSecretPassword");
    const tail = logger.readLatestLog(10);
    assert.match(tail, /step ok/);
    assert.ok(!tail.includes("mySuperSecretPassword"));

    // Debug snapshot (mock page with evaluate + screenshot)
    const fakePage = {
      evaluate: async () => ({
        url: "https://accountscenter.meta.com/account_overview/contact_points",
        title: "Accounts Center",
        dialogCount: 1,
        visibleDialogCount: 1,
        buttons: [{ tag: "button", text: "Next", visible: true }],
        inputs: [],
        canvases: [],
        links: [],
        scopeText: "confirmation code 123456",
      }),
      screenshot: async ({ path: outPath }) => {
        fs.writeFileSync(outPath, Buffer.from("PNG"));
      },
    };
    const saved = await logger.saveDebugArtifact({
      page: fakePage,
      step: "email-change-no-code",
      reason: "No code field",
      meta: { password: "hidden" },
    });
    assert.ok(saved && saved.json && saved.png);
    const jsonContent = fs.readFileSync(path.join(saved.dir, saved.json), "utf8");
    assert.ok(!jsonContent.includes("123456"));
    assert.ok(!jsonContent.includes("hidden"));
    assert.equal(logger.listDebugArtifacts().length, 2);
  } finally {
    if (savedLog === undefined) delete process.env.CREATOR_LOG_FILE; else process.env.CREATOR_LOG_FILE = savedLog;
    if (savedDbg === undefined) delete process.env.CREATOR_DEBUG_DIR; else process.env.CREATOR_DEBUG_DIR = savedDbg;
  }
});

test("otp.waitForOtp: fast-fails immediately on unauthorized_client OAuth error", async () => {
  const { waitForOtp } = require("../lib/otp");
  let calls = 0;
  await assert.rejects(
    waitForOtp(
      async () => { calls++; throw new Error("unauthorized_client"); },
      new Date(),
      { pollEveryMs: 10, maxMs: 5000, onLog: () => {} }
    ),
    (err) => err.code === "OAUTH_INVALID" && /reconnect/i.test(err.message)
  );
  assert.equal(calls, 1, "must NOT keep polling a permanently invalid OAuth token");
});

test("creator.attachPageDiagnostics: logs pageerror, console error, and HTTP 4xx/5xx while deduplicating and skipping static assets", () => {
  const handlers = {};
  const fakePage = { on: (ev, fn) => { handlers[ev] = fn; } };
  const logs = [];
  attachPageDiagnostics(fakePage, (m) => logs.push(m), "ac");

  handlers.pageerror(new Error("Boom refresh_token=secret123"));
  handlers.pageerror(new Error("Boom refresh_token=secret123")); // dup skipped
  handlers.console({ type: () => "error", text: () => "GraphQL error occurred" });
  handlers.console({ type: () => "log", text: () => "ignored info" });
  handlers.response({ status: () => 404, url: () => "https://muse.ai/logo.png", request: () => ({ method: () => "GET" }) }); // static skipped
  handlers.response({ status: () => 429, url: () => "https://accountscenter.meta.com/api/graphql/?doc=1", request: () => ({ method: () => "POST" }) });

  assert.equal(logs.length, 3, "expected 3 deduplicated diagnostic lines, got: " + JSON.stringify(logs));
  assert.ok(!logs[0].includes("secret123"), "secrets must be redacted");
  assert.match(logs[0], /^\[PAGEERR:ac\]/);
  assert.match(logs[1], /^\[CONSOLE:ac\] GraphQL error occurred/);
  assert.match(logs[2], /^\[NET:429:ac\] POST https:\/\/accountscenter\.meta\.com\/api\/graphql\//);
  assert.ok(!logs[2].includes("doc=1"), "query string must be stripped");

  // Safe no-op on minimal stub without .on()
  assert.doesNotThrow(() => attachPageDiagnostics({}, () => {}, "stub"));
});

test("runner strict auto-finish: retries incomplete account until created, auto-marks prior rows Superseded, and counts unique accounts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-autofinish-"));
  const savedPool = process.env.CREATOR_GMAIL_POOL_FILE;
  const savedInvite = process.env.CREATOR_INVITE_POOL_FILE;
  const savedResults = process.env.CREATOR_RESULTS_FILE;
  const savedGmail = process.env.CREATOR_GMAIL;
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_INVITE_POOL_FILE = path.join(tmpDir, "invite-pool.json");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_GMAIL = "auto1@gmail.com";

  delete require.cache[require.resolve("../lib/gmailpool")];
  delete require.cache[require.resolve("../lib/invitepool")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];

  const { Runner } = require("../lib/runner");
  const results = require("../lib/results");
  const calls = [];
  const runner = new Runner({
    maxFinishRetries: 2,
    createFn: async (opts) => {
      calls.push(opts.domainMail);
      if (calls.length === 1) {
        return {
          gmail: opts.domainMail,
          domainMail: opts.domainMail,
          signupGmail: opts.gmail,
          status: "created_needs_removal",
          error: "transient hiccup",
          vpnLocation: "",
        };
      }
      return {
        gmail: opts.domainMail,
        domainMail: opts.domainMail,
        signupGmail: opts.gmail,
        status: "created",
        error: "",
        vpnLocation: "us-free-10",
      };
    },
    vpnFactory: () => ({ locations: () => [], disconnect: async () => {} }),
  });

  try {
    assert.equal(runner.start({ emails: ["first@atomicmail.io", "second@atomicmail.io"], gapMinMs: 0, gapMaxMs: 0 }), true);
    await runner._runPromise;

    // Must finish "first@atomicmail.io" (retry #1) BEFORE starting "second@atomicmail.io"!
    assert.deepEqual(calls, ["first@atomicmail.io", "first@atomicmail.io", "second@atomicmail.io"]);
    const rows = results.loadResults();
    const firstOld = rows.find((r) => r.domainMail === "first@atomicmail.io" && r.status === "created_needs_removal");
    assert.equal(firstOld.tag, "Superseded", "older incomplete row must be auto-marked Superseded");

    const st = runner.getStatus();
    assert.equal(st.createdCount, 2, "unique completed accounts must be 2");
    assert.equal(st.pendingChangeCount, 0, "resolved pending row must not inflate pendingChangeCount");
  } finally {
    if (savedPool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = savedPool;
    if (savedInvite === undefined) delete process.env.CREATOR_INVITE_POOL_FILE; else process.env.CREATOR_INVITE_POOL_FILE = savedInvite;
    if (savedResults === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = savedResults;
    if (savedGmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = savedGmail;
  }
});

test("emaillist.generateDotVariants: rejects empty local parts", () => {
  assert.throws(() => generateDotVariants("...@atomicmail.io", 10), /valid email/i);
  assert.throws(() => generateDotVariants("+.tag@atomicmail.io", 10), /valid email/i);
  assert.deepEqual(generateDotVariants("a@atomicmail.io", 5), ["a@atomicmail.io"]);
});

test("creator.isInviteRedeemConfirmed: rejects static promo copy and accepts real confirmation", () => {
  assert.equal(isInviteRedeemConfirmed("Share to get 1B bonus tokens!", "Share to get 1B bonus tokens!"), false);
  assert.equal(isInviteRedeemConfirmed("Enter your invite code", "Enter your invite code"), false);
  assert.equal(isInviteRedeemConfirmed("Invite code redeemed successfully!", "Enter your invite code"), true);
  assert.equal(isInviteRedeemConfirmed("Code applied! 1B tokens credited", "Enter code"), true);
  assert.equal(isInviteRedeemConfirmed("Applied — enjoy your bonus", "Enter code"), true);
});

test("creator.handleInviteAndRedeem: logs missing modal input and falls back to Settings Redeem invite code", async () => {
  let state = "chat"; // chat -> invite -> settings -> redeem -> redeemed
  let filledValue = "";
  const logs = [];
  const makeEl = (text, onClick) => ({
    innerText: async () => text,
    getAttribute: async () => "",
    isVisible: async () => true,
    isEnabled: async () => true,
    click: async () => { if (onClick) onClick(); },
    fill: async (val) => { filledValue = val; },
  });
  const currentControls = () => {
    if (state === "chat") return [makeEl("Invite", () => { state = "invite"; })];
    if (state === "invite") return [makeEl("Copy", () => {})];
    if (state === "settings") return [makeEl("Redeem invite code", () => { state = "redeem"; })];
    if (state === "redeem") return [makeEl("Redeem", () => { state = "redeemed"; })];
    return [];
  };
  const currentInputs = () => (state === "redeem" ? [makeEl("", null)] : []);
  const makeLoc = (getter) => ({
    count: async () => getter().length,
    nth: (i) => getter()[i],
    first: () => getter()[0] || { isVisible: async () => false },
    last: () => makeLoc(getter),
    locator: (sub) => (sub.includes("input") ? makeLoc(currentInputs) : makeLoc(getter)),
  });
  const fakePage = {
    url: () => "https://muse.ai/chat",
    locator: (sel) => {
      if (sel.includes("input")) return makeLoc(currentInputs);
      if (sel.includes("[role=\"dialog\"]")) return { count: async () => 0, last: () => ({ count: async () => 0, locator: () => makeLoc(currentInputs) }) };
      return makeLoc(currentControls);
    },
    evaluate: async (fn) => {
      if (state === "invite") return "Share link https://muse.ai/invite/OWN99X\n2 invites left";
      if (state === "settings") return "Settings\nGeneral\nUsage\nRedeem invite code";
      if (state === "redeem") return "Settings\nRedeem invite code";
      if (state === "redeemed") return "Settings\nInvite code redeemed successfully! 1B tokens added.";
      return "Chat ready";
    },
    keyboard: {
      press: async (key) => {
        if (key === "Escape") state = "chat";
        if (key === "Control+,") state = "settings";
      },
    },
  };

  const out = await handleInviteAndRedeem({
    page: fakePage,
    redeemCode: "SAMPLE1",
    onLog: (m) => logs.push(m),
  });
  assert.equal(filledValue, "SAMPLE1", "Settings fallback must fill the invite code");
  assert.equal(out.redeemCodeUsed, "SAMPLE1", "must confirm redeem after Settings fallback succeeds");
  assert.equal(out.inviteCode, "OWN99X", "must still extract account's own invite code from modal");
  assert.equal(out.inviteLink, "https://muse.ai/invite/OWN99X");
  assert.ok(logs.some((l) => l.includes("[INVITE:REDEEM] No visible redeem input found in modal.")), "must log missing modal input");
  assert.ok(logs.some((l) => l.includes("[INVITE:REDEEM:SETTINGS]")), "must log Settings fallback");
});

test("url.classifyCreationPage: detects Meta checkpoint and session_expired cleanly", () => {
  const { classifyCreationPage } = require("../lib/url");
  const cp = classifyCreationPage({
    url: "https://auth.meta.com/checkpoints/675270400317265/?next=https%3A%2F%2Fauth.meta.com%2Frecover%2F",
    title: "Meta",
    text: "Confirm that you're human to use your account\nContinue",
  });
  assert.equal(cp.state, "checkpoint");

  const exp = classifyCreationPage({
    url: "https://muse.ai/",
    title: "Muse",
    text: "Log in or create an account\nYour login session expired. Please try again.",
  });
  assert.equal(exp.state, "session_expired");
});

test("logger.redactSecrets: Luhn-checks card redaction so checkpoint IDs stay readable", () => {
  const logger = require("../lib/logger");
  const out = logger.redactSecrets("URL https://auth.meta.com/checkpoints/675270400317265/ card 4111 1111 1111 1111");
  assert.ok(out.includes("675270400317265"), "checkpoint ID must NOT be redacted as a card");
  assert.ok(!out.includes("4111 1111 1111 1111"), "real Luhn-valid card number MUST be redacted");
  assert.ok(out.includes("[REDACTED_CARD]"));
});

test("runner: pauses immediately on Meta CHECKPOINT instead of hammering next accounts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-checkpoint-"));
  const savedPool = process.env.CREATOR_GMAIL_POOL_FILE;
  const savedInvite = process.env.CREATOR_INVITE_POOL_FILE;
  const savedResults = process.env.CREATOR_RESULTS_FILE;
  const savedGmail = process.env.CREATOR_GMAIL;
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_INVITE_POOL_FILE = path.join(tmpDir, "invite-pool.json");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_GMAIL = "cp1@gmail.com";

  delete require.cache[require.resolve("../lib/gmailpool")];
  delete require.cache[require.resolve("../lib/invitepool")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];

  const pool = require("../lib/gmailpool");
  const { Runner } = require("../lib/runner");
  let attempts = 0;
  const runner = new Runner({
    createFn: async () => {
      attempts++;
      const err = new Error("Meta security checkpoint (human verification required) at https://auth.meta.com/checkpoints/675270400317265/");
      err.code = "CHECKPOINT";
      throw err;
    },
    vpnFactory: () => ({ locations: () => [], disconnect: async () => {} }),
  });
  try {
    assert.equal(runner.start({ emails: ["x@atomicmail.io", "y@atomicmail.io"], gapMinMs: 0, gapMaxMs: 0 }), true);
    const deadline = Date.now() + 3000;
    while (!runner.pendingPause && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(attempts, 1, "must NOT keep hammering accounts after checkpoint");
    assert.ok(runner.pendingPause, "must pause on checkpoint");
    assert.match(runner.pendingPause.reason, /checkpoint/i);
    assert.equal(pool.getAccount("cp1@gmail.com").status, "cooldown");
    runner.stop();
    await runner._runPromise;
  } finally {
    if (savedPool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = savedPool;
    if (savedInvite === undefined) delete process.env.CREATOR_INVITE_POOL_FILE; else process.env.CREATOR_INVITE_POOL_FILE = savedInvite;
    if (savedResults === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = savedResults;
    if (savedGmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = savedGmail;
  }
});

test("live 25 Dec regressions: revealed invite code, 1B tokens left confirmation, and slow-down rate limit", () => {
  // 1. Live modal text after scratch card revealed
  const modalText = "Invite friends Invite a friend and you'll both get 1 billion Muse tokens when they redeem your code in Settings within 48 hours of joining. 3 uses left. INV99X Invite code revealed: INV99X Copy referral link";
  assert.equal(extractInviteCode(modalText, "SAMPLE1"), "INV99X");
  assert.deepEqual(extractRemainingUses(modalText), { remaining: 3, used: null, max: null, exhausted: false });

  // 2. Live Settings Usage text showing redeemed 1B bonus
  assert.equal(isInviteRedeemConfirmed("Additional tokens\nNever expires\n0% used (1B tokens left)", "Redeem invite code"), true);

  // 3. Live Meta Accounts Center red rate-limit error
  const slowDown = "Add email address You may want to slow down or stop to avoid a restriction on your account. We limit how often you can post, comment or do other things in a given amount of time";
  assert.match(detectAddEmailBlockReason(slowDown, "y.ourname@atomicmail.io"), /blocked.*slow down/i);
});

test("cardstore: persists locally, survives reload, masks GET metadata, and clears cleanly", () => {
  const cardStore = require("../lib/cardstore");
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "muse-card-")), "card-info.json");

  const saved = cardStore.saveCardInfo(
    { number: "4111 1111 1111 4242", expiry: "12/29", cvc: "999", name: "Test User", zip: "10001" },
    tmpFile
  );
  assert.equal(saved.number, "4111 1111 1111 4242");

  const loaded = cardStore.loadCardInfo(tmpFile);
  assert.deepEqual(loaded, saved);

  const meta = cardStore.publicCardMeta(loaded);
  assert.deepEqual(meta, { hasCardInfo: true, last4: "4242", expiry: "12/29", name: "Test User", zip: "10001" });
  assert.ok(!("number" in meta) && !("cvc" in meta), "publicCardMeta must NEVER leak full number or CVC");

  cardStore.saveCardInfo(null, tmpFile);
  assert.equal(cardStore.loadCardInfo(tmpFile), null);
  assert.equal(fs.existsSync(tmpFile), false);
});

test("decision engine: classifies Meta errors and avoids blind retry on slow-down", () => {
  const { classifyMetaError, decideNextAction } = require("../lib/decision");

  assert.equal(classifyMetaError("You may want to slow down or stop to avoid a restriction", ""), "meta_slow_down");
  assert.equal(classifyMetaError("Confirm that you're human", "CHECKPOINT"), "checkpoint");
  assert.equal(classifyMetaError("unauthorized_client", "OAUTH_INVALID"), "oauth_invalid");
  assert.equal(classifyMetaError("Could not open popup", ""), "transient");

  const slowPlan = decideNextAction({
    row: { status: "created_needs_email_change", error: "Meta blocked adding email (You may want to slow down or stop to avoid a restriction on your account.)." },
    isSameMail: false,
    finishRetries: 0,
    maxFinishRetries: 2,
    hasHealthyAltGmail: true,
  });
  assert.equal(slowPlan.action, "COOLDOWN_AND_PAUSE", "must NEVER blindly retry 2s later on Meta slow-down");
  assert.equal(slowPlan.cooldownMs, 60 * 60 * 1000);

  const uiPlan = decideNextAction({
    row: { status: "created_needs_removal", error: "Could not open old mail popup" },
    isSameMail: false,
    finishRetries: 0,
    maxFinishRetries: 2,
  });
  assert.equal(uiPlan.action, "AUTO_FINISH_RETRY");

  const oauthPlan = decideNextAction({
    row: { status: "failed", error: "unauthorized_client" },
    errCode: "OAUTH_INVALID",
    hasHealthyAltGmail: true,
    switchRetries: 0,
    maxSwitches: 3,
  });
  assert.equal(oauthPlan.action, "COOLDOWN_AND_SWITCH");

  assert.equal(isPromoOverlayText("Connect to shop smarter and faster with Muse Walmart Expedia Shop Pay"), true);
  assert.equal(isPromoOverlayText("Invite friends 3 uses left. Invite code revealed: INV99X Copy referral link"), false);
});

test("gmailpool + runner: rotates healthy Gmails LRU per creation and pauses immediately on Meta slow-down", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-lru-"));
  const savedPool = process.env.CREATOR_GMAIL_POOL_FILE;
  const savedInvite = process.env.CREATOR_INVITE_POOL_FILE;
  const savedResults = process.env.CREATOR_RESULTS_FILE;
  const savedGmail = process.env.CREATOR_GMAIL;
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_INVITE_POOL_FILE = path.join(tmpDir, "invite-pool.json");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_GMAIL = "g1@gmail.com";

  delete require.cache[require.resolve("../lib/gmailpool")];
  delete require.cache[require.resolve("../lib/invitepool")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];

  const pool = require("../lib/gmailpool");
  const gmailLib = require("../lib/gmail");
  const origIsConnected = gmailLib.isConnected;
  gmailLib.isConnected = () => true; // isolate test from real local config/ token files

  try {
    pool.addAccount({ email: "g1@gmail.com", makeActive: true });
    pool.addAccount({ email: "g2@gmail.com" });
    pool.addAccount({ email: "g3@gmail.com" });

    // Direct LRU rotation check across 3 connected accounts
    pool.markSuccess("g1@gmail.com");
    const r1 = pool.rotateAfterAccount("g1@gmail.com");
    assert.equal(r1.email, "g2@gmail.com");
    pool.markSuccess("g2@gmail.com");
    const r2 = pool.rotateAfterAccount("g2@gmail.com");
    assert.equal(r2.email, "g3@gmail.com");

    // Full runner check: 2 created accounts must use 2 different Gmails,
    // then a Meta "slow down" on the 3rd must PAUSE on attempt 1 (no 2s retry loop!)
    pool.setActiveAccount("g1@gmail.com");
    const { Runner } = require("../lib/runner");
    const usedGmails = [];
    let slowAttempts = 0;
    const runner = new Runner({
      maxFinishRetries: 2,
      createFn: async (opts) => {
        usedGmails.push(opts.gmail);
        if (opts.domainMail === "m3@atomicmail.io") {
          slowAttempts++;
          return {
            gmail: opts.domainMail,
            domainMail: opts.domainMail,
            signupGmail: opts.gmail,
            status: "created_needs_email_change",
            error: "Meta blocked adding email (You may want to slow down or stop to avoid a restriction on your account.).",
            vpnLocation: "us-free-10",
          };
        }
        return {
          gmail: opts.domainMail,
          domainMail: opts.domainMail,
          signupGmail: opts.gmail,
          status: "created",
          error: "",
          vpnLocation: "us-free-10",
        };
      },
      vpnFactory: () => ({ locations: () => [], disconnect: async () => {} }),
    });

    assert.equal(runner.start({ emails: ["m1@atomicmail.io", "m2@atomicmail.io", "m3@atomicmail.io"], gapMinMs: 0, gapMaxMs: 0 }), true);
    const deadline = Date.now() + 3000;
    while (!runner.pendingPause && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(slowAttempts, 1, "must NOT auto-retry 2s later on Meta slow-down");
    assert.ok(runner.pendingPause, "must pause immediately on Meta slow-down");
    assert.notEqual(usedGmails[0], usedGmails[1], "per-creation LRU rotation must switch Gmails after account 1");
    runner.stop();
    await runner._runPromise;
  } finally {
    gmailLib.isConnected = origIsConnected;
    if (savedPool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = savedPool;
    if (savedInvite === undefined) delete process.env.CREATOR_INVITE_POOL_FILE; else process.env.CREATOR_INVITE_POOL_FILE = savedInvite;
    if (savedResults === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = savedResults;
    if (savedGmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = savedGmail;
  }
});

test("start gate enforces >=3 connected Gmails and required card info, and gmail.authUrl passes select_account + login_hint", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-gate-"));
  const saved = {
    ovpn: process.env.OVPN_DIR,
    emails: process.env.CREATOR_EMAIL_LIST_FILE,
    results: process.env.CREATOR_RESULTS_FILE,
    pool: process.env.CREATOR_GMAIL_POOL_FILE,
    card: process.env.CREATOR_CARD_FILE,
    gmail: process.env.CREATOR_GMAIL,
    minG: process.env.MIN_CONNECTED_GMAILS,
    reqC: process.env.REQUIRE_CARD_FOR_START,
    cid: process.env.GOOGLE_OAUTH_CLIENT_ID,
    csec: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  };
  const ovpnDir = path.join(tmpDir, "ovpn");
  fs.mkdirSync(ovpnDir, { recursive: true });
  fs.writeFileSync(path.join(ovpnDir, "us-free-1.protonvpn.udp.ovpn"), "# ovpn\n");
  const emailFile = path.join(tmpDir, "email.txt");
  fs.writeFileSync(emailFile, "test1@atomicmail.io\n");
  process.env.OVPN_DIR = ovpnDir;
  process.env.CREATOR_EMAIL_LIST_FILE = emailFile;
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_CARD_FILE = path.join(tmpDir, "card-info.json");
  process.env.CREATOR_GMAIL = "a1@gmail.com";
  delete process.env.MIN_CONNECTED_GMAILS;
  delete process.env.REQUIRE_CARD_FOR_START;
  process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client-id";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-client-secret";

  delete require.cache[require.resolve("../lib/gmail")];
  delete require.cache[require.resolve("../lib/gmailpool")];
  delete require.cache[require.resolve("../lib/cardstore")];
  delete require.cache[require.resolve("../lib/emaillist")];
  delete require.cache[require.resolve("../lib/results")];
  delete require.cache[require.resolve("../lib/runner")];
  delete require.cache[require.resolve("../server")];

  const gmailLib = require("../lib/gmail");
  const pool = require("../lib/gmailpool");
  pool.addAccount({ email: "a1@gmail.com", makeActive: true });
  pool.addAccount({ email: "a2@gmail.com" });

  // OAuth URL must include select_account + login_hint
  const origIsConn = gmailLib.isConnected;
  const urlStr = gmailLib.authUrl({
    which: "creator",
    redirectUri: "http://127.0.0.1:8787/api/auth/gmail/callback",
    state: "abc123",
    loginHint: "target@gmail.com",
  });
  assert.match(urlStr, /prompt=select_account(?:\+|%20)consent/);
  assert.match(urlStr, /login_hint=target%40gmail\.com/);

  // tokenMatchesClient detects mismatch vs legacy
  const origLoad = gmailLib.loadToken;
  const fakeTokenFile = "tmp-mismatch.json";
  const tokenFull = gmailLib.tokenPath("creator", fakeTokenFile);
  fs.writeFileSync(tokenFull, JSON.stringify({ refresh_token: "r", _clientId: "other-client" }));
  try {
    assert.equal(gmailLib.tokenMatchesClient("creator", fakeTokenFile), false);
    const { server } = require("../server");
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // 1) Fewer than 3 connected Gmails -> 400
      gmailLib.isConnected = () => false;
      let r1 = await fetch(`${base}/api/start`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ countries: ["us"], gapMinSec: 0, gapMaxSec: 0 }),
      });
      assert.equal(r1.status, 400);
      assert.match((await r1.json()).error, /At least 3 connected Gmail/i);

      // Readiness reports both required checks
      const ready = await (await fetch(`${base}/api/readiness`)).json();
      assert.equal(ready.checks.find((c) => c.id === "gmail_min_3").required, true);
      assert.equal(ready.checks.find((c) => c.id === "card_info").required, true);
      assert.equal(ready.canStart, false);

      // 2) 3 connected Gmails, but NO card saved -> 400
      pool.addAccount({ email: "a3@gmail.com" });
      gmailLib.isConnected = () => true;
      let r2 = await fetch(`${base}/api/start`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ countries: ["us"], gapMinSec: 0, gapMaxSec: 0 }),
      });
      assert.equal(r2.status, 400);
      assert.match((await r2.json()).error, /card info is required/i);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    gmailLib.isConnected = origIsConn;
    try { fs.unlinkSync(tokenFull); } catch {}
    if (saved.ovpn === undefined) delete process.env.OVPN_DIR; else process.env.OVPN_DIR = saved.ovpn;
    if (saved.emails === undefined) delete process.env.CREATOR_EMAIL_LIST_FILE; else process.env.CREATOR_EMAIL_LIST_FILE = saved.emails;
    if (saved.results === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = saved.results;
    if (saved.pool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = saved.pool;
    if (saved.card === undefined) delete process.env.CREATOR_CARD_FILE; else process.env.CREATOR_CARD_FILE = saved.card;
    if (saved.gmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = saved.gmail;
    if (saved.minG === undefined) delete process.env.MIN_CONNECTED_GMAILS; else process.env.MIN_CONNECTED_GMAILS = saved.minG;
    if (saved.reqC === undefined) delete process.env.REQUIRE_CARD_FOR_START; else process.env.REQUIRE_CARD_FOR_START = saved.reqC;
    if (saved.cid === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = saved.cid;
    if (saved.csec === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; else process.env.GOOGLE_OAUTH_CLIENT_SECRET = saved.csec;
  }
});

test("26 Dec morning regressions: live Chat UI alive detection, Muse Network promo modal, and OpenVPN replay mute", () => {
  const { classifyCreationPage } = require("../lib/url");
  const { buildOpenVpnCommand } = require("../lib/vpn");

  const chatRes = classifyCreationPage({
    url: "https://muse.ai/",
    title: "Chat — Muse",
    text: "Chats Unread chats Open chat and side chats Call Invite Muse Dec 8, 3:03 PM User message: hello",
  });
  assert.equal(chatRes.state, "alive", "logged-in Muse chat must NOT be misclassified as unknown");

  assert.equal(isPromoOverlayText("Your Muse. Their Muse. Connected. Visit Muse Network"), true);
  assert.equal(isPromoOverlayText("Meet Muse for Windows Download for Windows"), true);

  const cmd = buildOpenVpnCommand({ bin: "openvpn", ovpnFile: "us.ovpn", credsFile: "c.txt" });
  assert.ok(cmd.args.includes("--mute-replay-warnings"), "OpenVPN must mute UDP replay warning spam");
});

test("POST /api/reset scope start_fresh clears setup cleanly and blocks while running", async () => {
  const pool = require("../lib/gmailpool");
  const cardStore = require("../lib/cardstore");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-fresh-"));
  const emailFile = path.join(tmpDir, "email.txt");
  const envFile = path.join(tmpDir, ".env");
  const ovpnDir = path.join(tmpDir, "ovpn");
  const configDir = path.join(tmpDir, "config");
  fs.mkdirSync(ovpnDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "gmail-creator-token.json"), JSON.stringify({ refresh_token: "fake" }));
  fs.writeFileSync(path.join(ovpnDir, "us-test.ovpn"), "client\n");
  fs.writeFileSync(emailFile, "a@atomicmail.io\n");
  fs.writeFileSync(envFile, "CREATOR_GMAIL=test@gmail.com\nGOOGLE_OAUTH_CLIENT_ID=cid123\nKEEP_ME=yes\n");

  const saved = {
    pool: process.env.CREATOR_GMAIL_POOL_FILE,
    card: process.env.CREATOR_CARD_FILE,
    results: process.env.CREATOR_RESULTS_FILE,
    invite: process.env.CREATOR_INVITE_POOL_FILE,
    emails: process.env.CREATOR_EMAIL_LIST_FILE,
    ovpn: process.env.OVPN_DIR,
    env: process.env.CREATOR_ENV_FILE,
    gmail: process.env.CREATOR_GMAIL,
    cid: process.env.GOOGLE_OAUTH_CLIENT_ID,
  };
  process.env.CREATOR_GMAIL_POOL_FILE = path.join(tmpDir, "gmail-pool.json");
  process.env.CREATOR_CARD_FILE = path.join(tmpDir, "card-info.json");
  process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
  process.env.CREATOR_INVITE_POOL_FILE = path.join(tmpDir, "invite-pool.json");
  process.env.CREATOR_EMAIL_LIST_FILE = emailFile;
  process.env.OVPN_DIR = ovpnDir;
  process.env.CREATOR_ENV_FILE = envFile;
  process.env.GMAIL_CONFIG_DIR = configDir;
  process.env.CREATOR_GMAIL = "test@gmail.com";
  process.env.GOOGLE_OAUTH_CLIENT_ID = "cid123";

  const { server, runner } = require("../server");
  const origRunning = runner.running;
  const origCard = runner.cardInfo;
  const origLogs = runner.logLines;
  const origConfigDir = process.env.GMAIL_CONFIG_DIR;

  pool.addAccount({ email: "test@gmail.com" });
  runner.cardInfo = cardStore.saveCardInfo({ number: "4111111111111111", expiry: "08/29", cvc: "123", name: "Test", zip: "10001" });
  runner.logLines = [{ t: new Date().toISOString(), msg: "old log" }];

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1) Refuses with 409 while a batch is running
    runner.running = true;
    const busyRes = await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "start_fresh" }),
    });
    assert.equal(busyRes.status, 409);

    // 2) Resets pool, card, CREATOR_GMAIL, logs, while keeping optional files untouched
    runner.running = false;
    const okRes = await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "start_fresh" }),
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(pool.getSummary().total, 0);
    assert.equal(fs.existsSync(path.join(configDir, "gmail-creator-token.json")), false, "creator token deleted inside isolated configDir");
    assert.equal(cardStore.loadCardInfo(), null);
    assert.equal(runner.cardInfo, null);
    assert.equal(runner.logLines.length, 0);
    assert.equal(process.env.CREATOR_GMAIL, "");
    assert.equal(process.env.GOOGLE_OAUTH_CLIENT_ID, "cid123", "optional OAuth keys preserved by default");
    assert.equal(fs.readFileSync(emailFile, "utf8"), "a@atomicmail.io\n", "optional email.txt preserved by default");
    assert.ok(fs.existsSync(path.join(ovpnDir, "us-test.ovpn")), "optional .ovpn preserved by default");

    const envAfter = fs.readFileSync(envFile, "utf8");
    assert.ok(!envAfter.includes("CREATOR_GMAIL="), "CREATOR_GMAIL removed from .env");
    assert.ok(envAfter.includes("KEEP_ME=yes"), "unrelated .env keys preserved");

    // 3) With optional flags enabled, clears OAuth keys, .ovpn, and email.txt
    const fullRes = await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "start_fresh",
        clearOAuthKeys: true,
        clearOvpn: true,
        clearEmails: true,
      }),
    });
    assert.equal(fullRes.status, 200);
    const fullBody = await fullRes.json();
    assert.equal(fullBody.ovpnDeleted, 1);
    assert.equal(fullBody.emailsCleared, true);
    assert.equal(process.env.GOOGLE_OAUTH_CLIENT_ID, "");
    assert.equal(fs.readFileSync(emailFile, "utf8"), "");
    assert.equal(fs.existsSync(path.join(ovpnDir, "us-test.ovpn")), false);
  } finally {
    runner.running = origRunning;
    runner.cardInfo = origCard;
    runner.logLines = origLogs;
    await new Promise((r) => server.close(r));
    if (origConfigDir === undefined) delete process.env.GMAIL_CONFIG_DIR; else process.env.GMAIL_CONFIG_DIR = origConfigDir;
    if (saved.pool === undefined) delete process.env.CREATOR_GMAIL_POOL_FILE; else process.env.CREATOR_GMAIL_POOL_FILE = saved.pool;
    if (saved.card === undefined) delete process.env.CREATOR_CARD_FILE; else process.env.CREATOR_CARD_FILE = saved.card;
    if (saved.results === undefined) delete process.env.CREATOR_RESULTS_FILE; else process.env.CREATOR_RESULTS_FILE = saved.results;
    if (saved.invite === undefined) delete process.env.CREATOR_INVITE_POOL_FILE; else process.env.CREATOR_INVITE_POOL_FILE = saved.invite;
    if (saved.emails === undefined) delete process.env.CREATOR_EMAIL_LIST_FILE; else process.env.CREATOR_EMAIL_LIST_FILE = saved.emails;
    if (saved.ovpn === undefined) delete process.env.OVPN_DIR; else process.env.OVPN_DIR = saved.ovpn;
    if (saved.env === undefined) delete process.env.CREATOR_ENV_FILE; else process.env.CREATOR_ENV_FILE = saved.env;
    if (saved.gmail === undefined) delete process.env.CREATOR_GMAIL; else process.env.CREATOR_GMAIL = saved.gmail;
    if (saved.cid === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID; else process.env.GOOGLE_OAUTH_CLIENT_ID = saved.cid;
  }
});

test("26 Dec afternoon regressions: aren't able to create popup, birthday-only screen, and decision switch", async () => {
  const { classifyCreationPage } = require("../lib/url");
  const { classifyMetaError, decideNextAction } = require("../lib/decision");
  const { RE_CANT_CREATE, checkCantCreatePopup, fillBirthdayForm } = require("../lib/creator");

  // 1) New Meta refusal wording matches RE_CANT_CREATE + checkCantCreatePopup throws CANT_CREATE
  const refusalText = "Something went wrong You aren’t able to create an account based on the information you provided. OK";
  assert.equal(RE_CANT_CREATE.test(refusalText), true);
  let okClicked = false;
  const fakeRefusalPage = {
    locator: () => ({
      count: async () => 1,
      nth: () => ({
        isVisible: async () => true,
        innerText: async () => "OK",
        getAttribute: async () => "",
        click: async () => { okClicked = true; },
      }),
    }),
  };
  await assert.rejects(
    () => checkCantCreatePopup(fakeRefusalPage, null, { text: refusalText }),
    (err) => err && err.code === "CANT_CREATE"
  );
  assert.equal(okClicked, true, "OK button should be clicked on refusal popup");

  // 2) decision engine classifies new wording as cant_create & switches Gmail + 20m cooldown
  assert.equal(classifyMetaError(refusalText), "cant_create");
  const plan = decideNextAction({
    row: { status: "failed", error: refusalText },
    hasHealthyAltGmail: true,
    switchRetries: 0,
    maxSwitches: 2,
  });
  assert.equal(plan.action, "COOLDOWN_AND_SWITCH");
  assert.equal(plan.kind, "cant_create");
  assert.equal(plan.cooldownMs, 20 * 60 * 1000);

  // 3) url.classifyCreationPage detects birthday-only form
  const bdayState = classifyCreationPage({
    url: "https://muse.ai/",
    title: "Muse — Your Personal AI Agent from Meta",
    text: "What’s your birthday? This information won’t be public. Birthday Month December Day 26 Year 2026 Confirm",
  });
  assert.equal(bdayState.state, "birthday");

  // 4) fillBirthdayForm selects 18+ values into the 3 unlabelled <select> controls & clicks Confirm
  const picked = [];
  let confirmClicked = false;
  const fakeBdayPage = {
    locator: (sel) => {
      if (sel === "select") {
        return {
          count: async () => 3,
          nth: (idx) => ({
            getAttribute: async () => "",
            selectOption: async (v) => { picked[idx] = v; },
          }),
        };
      }
      return {
        count: async () => 1,
        nth: () => ({
          innerText: async () => "Confirm",
          getAttribute: async () => "",
          click: async () => { confirmClicked = true; },
        }),
      };
    },
  };
  const prof = await fillBirthdayForm({ page: fakeBdayPage, rng: () => 0.5, nowMs: Date.parse("2026-12-26T00:00:00Z") });
  assert.ok(prof.dob.year <= 2008, "selected birth year must be 18+");
  assert.equal(picked[2], String(prof.dob.year));
  assert.equal(confirmClicked, true);

  // 5) fillProfileForm clicks "Confirm" (Finish creating your account UI) and
  // falls back to custom Year trigger button when hidden <select> leaves button at current year
  const { fillProfileForm } = require("../lib/creator");
  const curYear = String(new Date().getFullYear());
  let customYearClicked = false;
  let customYearPicked = "";
  let profileConfirmClicked = false;
  const filledNames = [];
  const fakeFinishPage = {
    locator: (sel) => {
      if (/first/i.test(sel)) {
        return {
          first: () => ({
            count: async () => 1,
            fill: async (v) => { filledNames.push(v); },
            locator: () => ({ count: async () => 0 }),
            press: async () => {},
          }),
        };
      }
      if (/last/i.test(sel)) {
        return {
          first: () => ({
            count: async () => 1,
            fill: async (v) => { filledNames.push(v); },
          }),
        };
      }
      if (sel === "select") {
        return {
          count: async () => 3,
          nth: () => ({ getAttribute: async () => "", selectOption: async () => {} }),
        };
      }
      if (sel === "button, [role=combobox]") {
        return {
          count: async () => 1,
          nth: () => ({
            isVisible: async () => true,
            getAttribute: async () => "",
            innerText: async () => "Year " + curYear,
            click: async () => { customYearClicked = true; },
          }),
        };
      }
      if (/role="option"/.test(sel)) {
        return {
          count: async () => 1,
          nth: () => ({
            isVisible: async () => true,
            innerText: async () => "2000",
            getAttribute: async () => "2000",
            scrollIntoViewIfNeeded: async () => {},
            click: async () => { customYearPicked = "2000"; },
          }),
        };
      }
      return {
        count: async () => 1,
        nth: () => ({
          innerText: async () => "Confirm",
          getAttribute: async () => "",
          click: async () => { profileConfirmClicked = true; },
        }),
      };
    },
  };
  const prof2 = await fillProfileForm({ page: fakeFinishPage, rng: () => 0.25, nowMs: Date.parse("2026-12-26T00:00:00Z") });
  assert.equal(filledNames.length, 2);
  assert.equal(customYearClicked, true, "must fall back to visible Year button if text stays on current year");
  assert.equal(profileConfirmClicked, true, "must click Confirm button on Finish creating your account form");
  assert.ok(prof2.dob.year <= 2008);
});

test("26 Dec screenshots: Confirm your age choice/card, 6-box Redeem a code, and Scratch to reveal button", async () => {
  const { classifyCreationPage } = require("../lib/url");
  const { handleAgeVerification, revealScratchCard, tryRedeemInScope } = require("../lib/creator");

  // 1) "Confirm your age" choice screen (muse.ai/access/verification) -> identity_verification
  const choice = classifyCreationPage({
    url: "https://muse.ai/access/verification",
    title: "Muse",
    text: "Confirm your age Choose a secure way to confirm your age. Upload ID photos Use a credit card",
  });
  assert.equal(choice.state, "identity_verification");

  // 2) handleAgeVerification clicks "Use a credit card", fills fallback 4-input card form, clicks Confirm
  let useCardClicked = false;
  let confirmAgeClicked = false;
  const filledVals = [];
  const fakeAgePage = {
    frames: () => [fakeAgePage],
    locator: (sel) => {
      if (/button|role=button|\[role/.test(sel)) {
        return {
          count: async () => 2,
          nth: (i) => ({
            isVisible: async () => true,
            innerText: async () => (i === 0 ? "Use a credit card" : "Confirm"),
            getAttribute: async () => "",
            click: async () => { if (i === 0) useCardClicked = true; else confirmAgeClicked = true; },
          }),
        };
      }
      if (/input:not/.test(sel)) {
        return {
          count: async () => 4,
          nth: (i) => ({
            isVisible: async () => true,
            fill: async (v) => { filledVals[i] = v; },
          }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
    evaluate: async () => ({ url: "https://muse.ai/access/disclosure", title: "Muse", text: "Get started with Muse Continue" }),
    url: () => "https://muse.ai/access/disclosure",
  };
  const nextAfterAge = await handleAgeVerification({
    page: fakeAgePage,
    cardInfo: { number: "4111111111111111", expiry: "10/30", cvc: "123", zip: "10001" },
  });
  assert.equal(useCardClicked, true, "must click Use a credit card first");
  assert.equal(confirmAgeClicked, true, "must click Confirm after filling card");
  assert.deepEqual(filledVals, ["4111111111111111", "10/30", "123", "10001"]);
  assert.equal(nextAfterAge.state, "disclosure");

  // 3) revealScratchCard clicks plain "Scratch to reveal" button
  let scratchedBtn = false;
  const fakeScratchPage = {
    locator: () => ({
      count: async () => 1,
      nth: () => ({
        isVisible: async () => true,
        innerText: async () => "Scratch to reveal",
        getAttribute: async () => "",
        click: async () => { scratchedBtn = true; },
      }),
    }),
  };
  const didScratch = await revealScratchCard(fakeScratchPage);
  assert.equal(didScratch, true);
  assert.equal(scratchedBtn, true);

  // 4) tryRedeemInScope fills 6 separate single-character boxes ("Redeem a code") and clicks Confirm
  const boxChars = [];
  let redeemConfirmClicked = false;
  let evalCalls = 0;
  const fakeRedeemPage = {
    locator: (sel) => {
      if (sel === '[role="dialog"], [aria-modal="true"]') {
        return { last: () => ({ count: async () => 0 }) };
      }
      if (/placeholder\*="code"/i.test(sel)) {
        return { first: () => ({ isVisible: async () => false }) };
      }
      if (/maxlength="1"/.test(sel)) {
        return {
          count: async () => 6,
          nth: (i) => ({
            isVisible: async () => true,
            fill: async (ch) => { boxChars[i] = ch; },
          }),
        };
      }
      return {
        count: async () => 1,
        nth: () => ({
          isVisible: async () => true,
          innerText: async () => "Confirm",
          getAttribute: async () => "",
          click: async () => { redeemConfirmClicked = true; },
        }),
      };
    },
    evaluate: async () => {
      evalCalls++;
      return evalCalls === 1
        ? "Redeem a code Redeem a friend's code within 48 hours Confirm"
        : "Additional tokens 1B tokens left";
    },
  };
  const redeemRes = await tryRedeemInScope({
    page: fakeRedeemPage,
    currentCode: "TEST99",
    triedCodes: new Set(),
    log: () => {},
  });
  assert.equal(redeemRes.inputFound, true);
  assert.equal(redeemRes.buttonFound, true);
  assert.equal(redeemRes.redeemCodeUsed, "TEST99");
  assert.deepEqual(boxChars, ["T", "E", "S", "T", "9", "9"]);
  assert.equal(redeemConfirmClicked, true);

  // 5) "Congratulations! Your code redemption was successful. You both got 1 billion Muse tokens."
  assert.equal(
    isInviteRedeemConfirmed(
      "Congratulations! Your code redemption was successful. You both got 1 billion Muse tokens.",
      "Redeem a code You'll both get 1 billion Muse tokens."
    ),
    true
  );
  // 6) "Add email" slow down / 177066345680802 warning is caught cleanly
  assert.ok(
    detectAddEmailBlockReason("You may want to slow down or stop to avoid a restriction on your account. https://www.facebook.com/help/177066345680802")
  );
});

test("teach mode: redacts sensitive values, skips Redeem modal, and routes OTP source accurately", async () => {
  const { redactTeachValue, sanitizeTeachUrl, chooseOtpSource, isInviteRedeemText } = require("../lib/teach");

  // Redacts passwords, card fields, Luhn card numbers, and 6-digit OTPs
  assert.equal(redactTeachValue({ type: "password" }, "hunter2"), "[REDACTED]");
  assert.equal(redactTeachValue({ autocomplete: "cc-number" }, "4111111111111111"), "[REDACTED]");
  assert.equal(redactTeachValue({ placeholder: "Security code" }, "874"), "[REDACTED]");
  assert.equal(redactTeachValue({ name: "field" }, "4111 1111 1111 1111"), "[REDACTED_CARD]");
  assert.equal(redactTeachValue({ placeholder: "Enter code" }, "123456"), "[REDACTED_OTP]");
  assert.equal(redactTeachValue({ placeholder: "First name" }, "Alex"), "Alex");

  // Keeps safe URL flags while stripping secret query params
  assert.equal(
    sanitizeTeachUrl("https://muse.ai/?activation_view=setup&token=secret123"),
    "https://muse.ai/?activation_view=setup"
  );

  // Never mistakes Invite / Redeem modal for an email OTP box
  assert.equal(isInviteRedeemText("Redeem a code Redeem a friend's code within 48 hours"), true);
  assert.equal(isInviteRedeemText("Enter the 6-digit confirmation code we sent to your email"), false);

  // Routes signup OTP to Gmail, email-change OTP to AtomicMail
  assert.equal(
    chooseOtpSource({ url: "https://muse.ai/", text: "Enter code", targetEmail: "t@atomicmail.io", signupGmail: "g@gmail.com" }),
    "creator"
  );
  assert.equal(
    chooseOtpSource({ url: "https://accountscenter.meta.com/account_overview/contact_points", text: "Enter confirmation code", targetEmail: "t@atomicmail.io", signupGmail: "g@gmail.com" }),
    "atomicmail"
  );

  // buildTeachVpnOptions passes VPN credentials from .env properly
  const { buildTeachVpnOptions } = require("../lib/teach");
  const vpnOpts = buildTeachVpnOptions({
    ovpnDir: "/tmp/ovpn",
    env: { SURFSHARK_USER: "u1", SURFSHARK_PASS: "p1", OPENVPN_BIN: "C:\\ovpn.exe" },
  });
  assert.equal(vpnOpts.user, "u1");
  assert.equal(vpnOpts.pass, "p1");
  assert.equal(vpnOpts.bin, "C:\\ovpn.exe");

  // GET /api/teach/status returns cleanly
  const { server } = require("../server");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/teach/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.active, false);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
