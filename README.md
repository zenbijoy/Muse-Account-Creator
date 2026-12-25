# Muse Account Creator (Smart Automation)

A local Windows automation dashboard for creating and managing Muse accounts with:
- **VPN-first signup** (connects US OpenVPN *before* every signup; reuses healthy tunnels across accounts)
- **Smart Gmail pool & LRU rotation** (requires **≥3 connected Gmails** to start, rotates automatically after every completed account to reduce rate limits)
- **Goal-oriented Decision Engine** (`lib/decision.js` — distinguishes transient UI glitches, Meta `slow down` / `177066345680802` limits, human-verification checkpoints, and `OAUTH_INVALID` errors)
- **Automatic Invite & Scratch-Card workflow** (reveals scratch cards, extracts codes + remaining uses, auto-switches exhausted codes, falls back to Settings → *Redeem invite code*, skips redeem when `1B tokens left` already exists)
- **Automatic email change + old Gmail removal + stale unconfirmed auto-heal**
- **Local verification card storage** (`config/card-info.json`, gitignored, `0600` mode, never logged, masked `last4` only in APIs)
- **Step-by-step screenshots for Accounts 1 & 2** + **Charming visual Live Log** with icons, filters, inline thumbnails & zoom lightbox

> **Privacy & Security:** All credentials (`.env`), OAuth tokens (`config/gmail-*.json`), card details (`config/card-info.json`), `.ovpn` files (`config/ovpn/`), target email lists (`email.txt`), logs, screenshots, and results (`data/`) live strictly on your laptop and are **gitignored**.

---

## Complete First-Time Setup Guide (Fresh User — Step by Step)

Follow these 8 steps once on a Windows 10/11 PC. Everything runs locally at `http://127.0.0.1:8787`.

### Prerequisites
| Requirement | Download / Link |
| --- | --- |
| **Node.js 20+** | https://nodejs.org/en/download |
| **OpenVPN Community (Windows)** | https://openvpn.net/community-downloads/ |
| **Git (optional)** | https://git-scm.com/download/win |
| **At least 3 Gmail accounts** | Used as signup/rotation pool |
| **1 AtomicMail account** | https://atomicmail.io (receives dot-trick OTPs in <1s) |
| **1 Verification Card** | Required before starting (stored locally in `config/card-info.json`, never logged) |

---

### Step 1 — Download & Install Dependencies
Open **PowerShell / Terminal as Administrator** (required for OpenVPN):
```bat
git clone https://github.com/zenbijoy/Muse-Account-Creator.git
cd Muse-Account-Creator
npm install
npx playwright install chromium
```
> **Shortcut for Windows:** After setup, double-click **`Start-App.bat`** (auto-elevates as Admin and opens `http://127.0.0.1:8787`).

---

### Step 2 — Download Free US VPN Configs (`.ovpn`) & OpenVPN Credentials
The app supports **ProtonVPN Free**, **VPNBook Free**, and **Surfshark** OpenVPN configs.

#### Option A — ProtonVPN Free (Recommended)
1. Sign up / log in: https://account.protonvpn.com/login
2. Go to **Downloads → OpenVPN configuration files**: https://account.protonvpn.com/downloads
   - Platform: **Windows** (or GNU/Linux)
   - Protocol: **UDP**
   - Download several **Free US** server `.ovpn` files (e.g. `us-free-5`, `us-free-10`, `us-free-14`, etc.).
3. **IMPORTANT — Get your OpenVPN Service Credentials (NOT your website login password!):**
   - On the same dashboard, open **Account → OpenVPN / IKEv2 username**: https://account.protonvpn.com/account#openvpn
   - Copy the **OpenVPN Username** and **OpenVPN Password**.

#### Option B — VPNBook Free (No Signup Required)
1. Visit: https://www.vpnbook.com/freevpn
2. Download the **US OpenVPN Certificate Bundle** (`.zip`) and extract the `.ovpn` files.
3. Copy the free **Username & Password** printed on that same page *(note: VPNBook rotates its password periodically)*.

#### Option C — Surfshark (Paid)
1. Download manual OpenVPN configs from https://my.surfshark.com/vpn/manual-setup/main/openvpn
2. Copy your Surfshark manual-setup service credentials.

#### Upload `.ovpn` files & save VPN login
- Copy all `.ovpn` files into `config\ovpn\` **OR** drag & drop them directly inside the dashboard's **VPN** tab.
- In the dashboard's **Settings** tab (or `.env`), enter your OpenVPN username & password (`SURFSHARK_USER` / `SURFSHARK_PASS` or `OPENVPN_USER` / `OPENVPN_PASS`).

---

### Step 3 — Set Up Google Cloud OAuth (`client_secret_*.json`)
This lets the app automatically read signup OTP codes from your Gmail accounts (read-only access: `gmail.readonly`).

1. **Create a new Google Cloud project:**
   https://console.cloud.google.com/projectcreate
2. **Enable the Gmail API:**
   https://console.cloud.google.com/apis/library/gmail.googleapis.com → click **Enable**.
3. **Configure the OAuth Consent Screen:**
   https://console.cloud.google.com/apis/credentials/consent
   - User Type: **External**
   - Publishing Status: **Testing**
   - Fill in App Name & Support Email → Save.
4. **Add ALL 3+ Gmail addresses as Test Users (CRITICAL!):**
   - Under **Audience → Test users**, click **+ Add users**.
   - Add **every single Gmail** you plan to connect (3 or more).
   - *If you skip a Gmail here, Google will block sign-in with `Error 403: access_denied`!*
5. **Create a Desktop App OAuth Client:**
   https://console.cloud.google.com/apis/credentials
   - Click **+ Create Credentials → OAuth client ID**
   - Application Type: **Desktop app**
   - Click **Create**, then click **Download JSON** (`client_secret_*.json`).
6. *(Optional check)* The app automatically uses `http://127.0.0.1:8787/api/auth/gmail/callback`. Desktop-app clients allow loopback redirects without extra registration.

---

### Step 4 — Start the App & Upload `client_secret_*.json`
1. Run **`Start-App.bat`** (or `npm start` in an Administrator terminal).
2. Open **`http://127.0.0.1:8787`** in your browser.
3. Go to the **Gmail & OTP** tab → upload your downloaded **`client_secret_*.json`**.

---

### Step 5 — Add & Connect At Least 3 Gmail Accounts
> The app **strictly enforces ≥3 connected Gmail accounts** before starting so load rotates cleanly and no single Gmail gets rate-limited.

1. Need Gmail accounts? Create **3+ real Gmail accounts** at **https://accounts.google.com/signup**.
2. In the **Gmail & OTP** tab, add each of your **3+ Gmail addresses** to the pool.
3. Click **Connect** beside each Gmail.
   - Google opens with account chooser (`select_account consent`) and `login_hint` pre-filled.
   - Select the **exact matching Gmail** and grant read-only access.
   - All connected accounts turn green (`Ready`), and any old cooldowns clear automatically.
4. Keep **Auto-Switch** and **Rotate per account (LRU)** enabled (on by default).

---

### Step 6 — Generate 200+ Target Emails from 1 Inbox (Dot-Trick)
> You do **not** need 200 separate email accounts! One inbox receives every dot-variant automatically.

1. Create a free base account at **https://atomicmail.io** (or use a real Gmail).
2. In the dashboard's **Emails Queue** tab, enter your base address (e.g. `yourname@atomicmail.io`) in the **Built-in Dot-Trick Email Generator** and click **Generate & Save** (generates 200+ unique variants into `email.txt`).
   - *External alternative:* **[Mailmeteor Dot-Trick Generator](https://mailmeteor.com/tools/gmail-generator)** — copy the output and paste it into `email.txt`.
3. In the **Gmail & OTP** tab, click **Open AtomicMail**, log in **once**, and leave that window open (the app polls email-change OTPs every 500ms).

> **Note:** Dot-trick works on `@gmail.com` and `@atomicmail.io` (verified live), not on Outlook/Yahoo. Always test with a small batch (5–10 accounts) and a small gap first.

---

### Step 7 — Save Verification Card & Invite Code
1. In the **Card & Invite** tab:
   - Enter your **age-verification card info** and click **Save**. It is stored **only on your laptop** in `config/card-info.json` (gitignored, mode `0600`), masked as `•••• XXXX` in the UI, and **never logged**.
   - *(Required before `Start Batch` unlocks.)*
2. Add your starting **Invite Code** (optional, e.g. a 10-use legacy code with Priority `100`, or grab codes from existing accounts using **Open & Grab Code**).

---

### Step 8 — Check Readiness & Start Batch
1. On the **Overview** tab, verify every required check is green (`Ready`):
   - ✅ Creation Gmail set
   - ✅ **At least 3 Gmails connected**
   - ✅ **Verification card saved**
   - ✅ VPN `.ovpn` configs uploaded
   - ✅ VPN login credentials saved
   - ✅ Target emails queue ready
   - ✅ AtomicMail fast OTP connected
2. Pick your **VPN country** (`US`), set a safe **Gap** (e.g. `30`–`60` seconds between accounts), and optionally tick **Show browser window** for your first test run.
3. Click **Start Batch** and open the **Live Log** tab:
   - Every event appears with **icons, color badges, and filter tabs** (`Decisions`, `VPN`, `OTP`, `Invite`, `Screenshots`, `Errors`).
   - **Accounts 1 & 2 automatically capture a screenshot at every milestone** — click any thumbnail to zoom!

---

## Automated End-to-End Workflow

```text
Pre-Flight Gate (≥3 connected Gmails + Card saved + VPN configs + AtomicMail + email.txt)
        │
        ▼
Connect US VPN BEFORE signup (reuses healthy tunnel across accounts)
        │
        ▼
Signup on muse.ai with least-recently-used (LRU) healthy Gmail + Auto Gmail OTP
        │
        ▼
Handle Profile / Disclosure / Existing Account / Waitlist / Age Verification
  └─ If Meta "Confirm that you're human" checkpoint → COOLDOWN + PAUSE (never bypassed)
        │
        ▼
Dismiss any shopping promo overlay → Open Invite Modal → Scratch card → Extract own code & uses
  └─ Redeem pool code via Invite Modal or Settings ("Redeem invite code")
  └─ Skip redeem if account already shows "1B tokens left" (saves pool codes)
        │
        ▼
Meta Accounts Center → Auto-heal stale "Not confirmed" email → Add & confirm AtomicMail dot-variant
        │
        ▼
Remove old signup Gmail → Mark prior incomplete rows "Superseded" → Save as "created"
        │
        ▼
Smart Decision Engine ([DECISION])
  ├─ created                    → NEXT_ACCOUNT + LRU rotate to next healthy Gmail
  ├─ transient UI hiccup        → AUTO_FINISH_RETRY (same Gmail, up to 2x) → else PAUSE_STUCK
  ├─ Meta slow down (177066345) → COOLDOWN 60m + PAUSE (never retries 2s later!)
  ├─ CHECKPOINT                 → COOLDOWN 60m + PAUSE for manual handling
  ├─ OAUTH_INVALID              → COOLDOWN 60m + AUTO-SWITCH to backup Gmail
  └─ OTP rejected / expired     → COOLDOWN 20m + AUTO-SWITCH to backup Gmail
```

---

## Common Troubleshooting

| Issue | Fix |
| --- | --- |
| **`Error 403: access_denied` during Gmail Connect** | Go to Google Cloud **OAuth consent screen → Audience → Test users** and add that exact Gmail address, then click **Connect** again. |
| **`unauthorized_client` / `OAUTH_INVALID`** | Your saved token came from an older `client_secret_*.json`. Re-upload the active JSON in **Gmail & OTP**, then reconnect that Gmail (cooldown auto-clears!). |
| **`Meta blocked adding email (slow down)` / `177066345680802`** | This is an **account-level** Meta rate limit (not IP-based). Let that Gmail rest **1–24 hours** and let the pool rotate to other healthy Gmails. |
| **`Confirm that you're human` checkpoint** | The app pauses automatically and cools down that Gmail. Handle it manually in a normal browser — the app never bypasses human verification. |
| **OpenVPN fails to connect** | Make sure you ran **`Start-App.bat` as Administrator**, OpenVPN Community is installed, and for **ProtonVPN** you used your **OpenVPN/IKEv2 credentials** (not website password). |
| **Start button disabled** | Check the orange banner at top — every required check (including **≥3 connected Gmails** and **card saved**) must be green. |

---

## Developer & Testing

Run the automated test suite (no real network/browser needed):
```bat
npm test
```

Key files:
- `server.js` — local HTTP API + strict pre-flight gates + OAuth flow
- `lib/runner.js` — batch orchestration, LRU Gmail rotation, step screenshots
- `lib/decision.js` — goal-oriented error classifier & action state machine
- `lib/creator.js` — Playwright automation (VPN-first, Invite/Scratch/Settings redeem, promo overlay auto-dismiss, Accounts Center email change & removal)
- `lib/gmail.js` / `lib/gmailpool.js` — Gmail OAuth (`select_account consent` + `login_hint`) & pool rotation
- `lib/atomicmail.js` — AtomicMail fast OTP extraction
- `lib/cardstore.js` — local gitignored card storage (`config/card-info.json`, `0600`)
- `lib/logger.js` — redacted disk logging (`data/logs/latest.log`) + debug/step snapshots (`data/logs/debug/`)
- `lib/vpn.js` — OpenVPN controller (ProtonVPN, VPNBook, Surfshark)
- `public/index.html` — dashboard UI, visual Live Log, screenshot timeline & zoom lightbox

## License
MIT — see [LICENSE](LICENSE).
