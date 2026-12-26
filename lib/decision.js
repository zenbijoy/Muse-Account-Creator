/**
 * decision.js — Goal-oriented decision engine for Muse account automation.
 * =========================================================================
 * Pure, deterministic state machine that translates every real Meta / Muse
 * outcome (from live logs & Meta Help 177066345680802 guidance) into the
 * safest, smartest next action — preventing blind 2-second retry loops on
 * restricted accounts while finishing recoverable UI hiccups automatically.
 *
 * NOTE: Security checkpoints ("Confirm that you're human") are ALWAYS paused
 * for the operator; this module never attempts to bypass anti-bot controls.
 */
"use strict";

function classifyMetaError(errMsg = "", errCode = "") {
  const code = String(errCode || "").toUpperCase();
  const msg = String(errMsg || "");
  if (code === "CHECKPOINT" || /meta security checkpoint|confirm that you['’]re human|human verification required/i.test(msg)) {
    return "checkpoint";
  }
  if (code === "OAUTH_INVALID" || /unauthorized_client|invalid_grant|invalid_client|oauth token error/i.test(msg)) {
    return "oauth_invalid";
  }
  if (
    code === "META_SLOW_DOWN" ||
    /slow down|avoid a restriction|we limit how often|177066345680802|temporarily blocked|too many (?:emails|attempts|requests|codes)|reached (?:the |a )?limit|can['’]t (?:add|make this change|send)|rate.?limit/i.test(msg)
  ) {
    return "meta_slow_down";
  }
  if (code === "SESSION_EXPIRED" || /login session expired|session expired/i.test(msg)) {
    return "session_expired";
  }
  if (/incorrect or has expired|signup code was not accepted|code was rejected|no otp arrived/i.test(msg)) {
    return "otp_rejected";
  }
  if (code === "CANT_CREATE" || /can['’]?t create|cannot create|unable to create|aren['’]?t able to create|not able to create/i.test(msg)) {
    return "cant_create";
  }
  return "transient";
}

/**
 * Decide the exact next workflow action after one account attempt.
 * Returns:
 *   { action, reason, cooldownMs, kind }
 * Where `action` is one of:
 *   - "NEXT_ACCOUNT"            (account done — mark prior Superseded, rotate Gmail LRU)
 *   - "AUTO_FINISH_RETRY"       (same account, same Gmail — recoverable UI glitch)
 *   - "COOLDOWN_AND_SWITCH"     (cool down this Gmail, switch to healthy alt, retry same mail)
 *   - "COOLDOWN_AND_PAUSE"      (cool down this Gmail, pause batch immediately)
 *   - "PAUSE_STUCK"             (retries exhausted — pause so next account never starts early)
 *   - "LOG_AND_NEXT"            (unrecoverable single-mail failure; log & proceed)
 */
function decideNextAction({
  row,
  errCode = "",
  errMsg = "",
  isSameMail = false,
  isStopped = false,
  finishRetries = 0,
  maxFinishRetries = 2,
  hasHealthyAltGmail = false,
  switchRetries = 0,
  maxSwitches = 1,
} = {}) {
  const status = String((row && row.status) || "");
  const message = String(errMsg || (row && row.error) || "");
  const code = String(errCode || (row && row.rateLimited ? "META_SLOW_DOWN" : "") || "");
  const kind = classifyMetaError(message, code);

  if (isStopped || status === "stopped") {
    return { action: "PAUSE_STUCK", kind: "stopped", cooldownMs: 0, reason: "Run stopped by user." };
  }

  if (status === "created") {
    return { action: "NEXT_ACCOUNT", kind: "ok", cooldownMs: 0, reason: "Account complete — resolve prior rows & rotate Gmail." };
  }

  // Human-verification checkpoint: NEVER bypass, NEVER hammer next account.
  if (kind === "checkpoint") {
    return {
      action: "COOLDOWN_AND_PAUSE",
      kind,
      cooldownMs: 60 * 60 * 1000,
      reason: "Meta human-verification checkpoint — cooling down 60m and pausing batch.",
    };
  }

  // OAuth credential broken: cool down 60m and switch immediately if possible.
  if (kind === "oauth_invalid") {
    if (hasHealthyAltGmail && switchRetries < maxSwitches) {
      return {
        action: "COOLDOWN_AND_SWITCH",
        kind,
        cooldownMs: 60 * 60 * 1000,
        reason: "Gmail OAuth token invalid — cooling down 60m and switching to healthy Gmail.",
      };
    }
    return {
      action: "COOLDOWN_AND_PAUSE",
      kind,
      cooldownMs: 60 * 60 * 1000,
      reason: "Gmail OAuth token invalid and no healthy backup Gmail available.",
    };
  }

  // Meta Help 177066345680802 ("slow down"): account-level rate limit!
  // Retrying 2s later resets/extends Meta's restriction timer — NEVER do it.
  if (kind === "meta_slow_down" && (status === "failed" || status === "created_needs_email_change" || status === "created_needs_removal")) {
    const cooldownMs = 60 * 60 * 1000;
    if (status === "failed" && hasHealthyAltGmail && switchRetries < maxSwitches) {
      return {
        action: "COOLDOWN_AND_SWITCH",
        kind,
        cooldownMs,
        reason: "Meta rate-limit (slow down) — cooling down 60m and switching to healthy Gmail.",
      };
    }
    // If email change was rate-limited on a created account, pause so we don't
    // abandon the attached Gmail OR keep poking Meta on that restricted account.
    return {
      action: "COOLDOWN_AND_PAUSE",
      kind,
      cooldownMs,
      reason: "Meta account-level rate-limit (slow down / 177066345680802) — cooling down 60m and pausing instead of retrying immediately.",
    };
  }

  // Recoverable incomplete accounts (when target != signup Gmail)
  if (
    (status === "created_needs_removal" || status === "created_needs_email_change" || status === "already_logged_in") &&
    !isSameMail
  ) {
    if (finishRetries < maxFinishRetries) {
      return {
        action: "AUTO_FINISH_RETRY",
        kind: status,
        cooldownMs: 0,
        reason: "Incomplete account (" + status + ") — auto-retrying completion (" + (finishRetries + 1) + "/" + maxFinishRetries + ") on same Gmail.",
      };
    }
    return {
      action: "PAUSE_STUCK",
      kind: status,
      cooldownMs: 0,
      reason: "Account still incomplete (" + status + ") after " + maxFinishRetries + " auto-retries — pausing before next account.",
    };
  }

  // OTP rejected / expired / cant_create on failed signup
  if (status === "failed" && (kind === "otp_rejected" || kind === "cant_create")) {
    const isHard = /incorrect or has expired|code was rejected|can['’]?t create|cannot create|unable to create|aren['’]?t able to create|not able to create/i.test(message);
    const cooldownMs = isHard ? 20 * 60 * 1000 : 5 * 60 * 1000;
    if (hasHealthyAltGmail && switchRetries < maxSwitches) {
      return {
        action: "COOLDOWN_AND_SWITCH",
        kind,
        cooldownMs,
        reason: "OTP/creation issue (" + kind + ") — cooling down " + Math.round(cooldownMs / 60000) + "m and switching Gmail.",
      };
    }
    return {
      action: "COOLDOWN_AND_PAUSE",
      kind,
      cooldownMs,
      reason: "OTP/creation issue (" + kind + ") and no healthy backup Gmail available.",
    };
  }

  // Session expired after OTP: try one fresh switch if backup exists, else move cleanly
  if (status === "failed" && kind === "session_expired") {
    if (hasHealthyAltGmail && switchRetries < maxSwitches) {
      return {
        action: "COOLDOWN_AND_SWITCH",
        kind,
        cooldownMs: 5 * 60 * 1000,
        reason: "Login session expired — cooling down 5m and switching Gmail.",
      };
    }
    return { action: "LOG_AND_NEXT", kind, cooldownMs: 0, reason: "Login session expired — logged failure and continuing." };
  }

  return { action: "LOG_AND_NEXT", kind, cooldownMs: 0, reason: "Logged result (" + (status || "unknown") + ")." };
}

module.exports = { classifyMetaError, decideNextAction };
