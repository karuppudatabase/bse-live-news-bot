# BSE Live Corporate Announcements Telegram Bot (Cloudflare Worker)

Automated Cloudflare Worker that polls **BSE Corporate Announcements** (`Board Meeting`, `Result`, `Company Update`) every minute from **8:00 AM to 9:00 PM IST every day** and sends instant formatted Telegram alerts to **one or multiple Telegram chats/channels/bots** simultaneously.

## Free-Tier Quota Optimization
- **Cron Runs:** `781 / day` (Free limit: `100,000 / day`)
- **KV Reads:** `781 / day` using a single daily JSON key `seen_bse_YYYYMMDD` (Free limit: `100,000 / day`)
- **KV Writes:** `~80–180 / day` on trading days (near `0` on weekends) — writes only when new announcements arrive (Free limit: `1,000 / day`)
- **Subrequests:** Automatically caps per-minute alerts based on the number of Telegram targets so total subrequests stay below `50 / run`.

---

## GitHub to Cloudflare Setup

### 1. Upload to GitHub
Create a new GitHub repository and upload these three files into the root folder:
- `worker.js`
- `wrangler.toml`
- `README.md`

### 2. Create KV Namespace in Cloudflare
1. Open **Cloudflare Dashboard → Storage & Databases → KV** and click **Create a namespace**.
2. Name it `NEWS_KV`, copy the generated **Namespace ID**, and replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.toml`.

### 3. Connect GitHub Repo to Cloudflare Workers
1. Open **Compute (Workers) → Workers & Pages → Create → Continue with GitHub**.
2. Select your repository, leave the build command blank, keep deploy command as `npx wrangler deploy`, and click **Save and Deploy**.

### 4. Configure Multi-Telegram Secrets
Go to **Worker → Settings → Variables and Secrets** and add:
- `TELEGRAM_BOT_TOKEN` = Your primary BotFather token
- `TELEGRAM_CHAT_ID` = Comma-separated Chat IDs for two or more destinations (e.g., `123456789,-1009876543210`)
- *(Optional second bot)* `TELEGRAM_BOT_TOKEN_2` and `TELEGRAM_CHAT_ID_2`

### 5. Seed Initial Filings
Visit `https://<your-worker-subdomain>.workers.dev/seed` once after deploying so existing filings from earlier today do not flood your chats.

---

## HTTP Endpoints
- `GET /status` — Check current IST time, schedule window, active Telegram target count, and tracked filings count.
- `GET /seed` — Silently mark current filings today as seen without sending alerts.
- `GET /run` — Trigger a live scan immediately outside the cron window.
