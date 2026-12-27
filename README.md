# SpEsHuL07 Hub

Personal gaming portal based in Luxembourg (`https://speshul07.win`) — featuring console boot & CFW guides, a physical game vault, live CS2 & Leetify telemetry, Premier rating history, and a PIN-protected Admin Console synced to GitHub via **Cloudflare Workers**, **Static Assets**, **Workers KV**, and **Cron Triggers**.

## Project Structure

### Root
- `wrangler.jsonc` — Cloudflare Worker configuration (`ASSETS`, `PREMIER_KV`, `AUTH_RATE_LIMITER`, plain `vars`, Workers Cache, observability, and 15-minute cron trigger)
- `.gitignore` — Prevents local secrets (such as `.dev.vars` or `.env`) from being committed

### Worker Backend (`src/`)
- `src/index.js` — Unified zero-dependency Cloudflare Worker replacing all legacy serverless functions:
  - Routes `/api/*` endpoints directly
  - Serves static assets from `./public` via `env.ASSETS`
  - Persists Premier rating & match history in `env.PREMIER_KV`
  - Runs the 15-minute scheduled `poll-premier` job via `scheduled()`
  - Enforces rate limiting on sensitive endpoints via `env.AUTH_RATE_LIMITER`

### Static Site (`public/`)
- `public/index.html` — SpEsHuL07 Hub UI, console guides, physical game vault, CS2 match history & telemetry dashboard, and Admin Console
- `public/hub-data.json` — Site data file storing profile info, status, and vault/guide data (updated via `/api/github-sync` so changes apply for all visitors)
- `public/js/premier-tracker.js` — Premier rating history and telemetry widgets

## API Endpoints & Scheduled Jobs

| Endpoint / Trigger | Method | Cache / Protection | Purpose |
| :--- | :--- | :--- | :--- |
| `/api/faceit` | `GET` | Edge cached (`max-age=120`) | Returns live FACEIT Data API v4 & Leetify telemetry |
| `/api/discord-app-icon` | `GET` / `HEAD` | Edge cached (`max-age=86400` on hit) | Redirects to Discord app icons for detected games via `/applications/{id}/rpc` and KV-cached detectable catalog fallback |
| `/api/premier-history` | `GET` | Edge cached (`max-age=60`) | Reads persisted Premier rating & match history from Workers KV (`PREMIER_KV`) |
| `/api/premier-refresh` | `POST` | `no-store`, `x-refresh-token`, rate limited | Triggers an on-demand Leetify telemetry refresh and updates KV |
| `/api/github-sync` | `GET` / `POST` | `no-store`, `x-admin-pin`, rate limited | Verifies `ADMIN_PIN` and commits `public/hub-data.json` updates via the GitHub Contents API |
| `poll-premier` | Cron (`*/15 * * * *`) | Internal Worker trigger | Polls Leetify automatically every 15 minutes and persists snapshots in `PREMIER_KV` |

## Bindings, Variables & Secrets

### Plain Variables (defined in `wrangler.jsonc` → `vars`)
| Variable | Value / Description |
| :--- | :--- |
| `FACEIT_NICKNAME` | Public FACEIT handle (`SpEsHuL07`) |
| `STEAM_ID_64` | Public Steam64 identifier (`76561199036391901`) |
| `PREMIER_RATING` *(optional)* | Manual fallback Premier rating used only if live APIs are offline (not set by default) |

### Worker Secrets (set in Cloudflare Dashboard → Settings → Variables and Secrets)
| Secret | Requirement | Description |
| :--- | :--- | :--- |
| `FACEIT_API_KEY` | Required | FACEIT Data API v4 server-side key |
| `LEETIFY_API_KEY` | Required | Leetify Public API v3 key for Premier & match telemetry |
| `ADMIN_PIN` | Required | Server-side Admin Console PIN protecting `/api/github-sync` |
| `ADMIN_REFRESH_TOKEN` | Required for manual refresh | Secret passphrase protecting `POST /api/premier-refresh` (`x-refresh-token` header) |
| `GITHUB_TOKEN` | Required for sync | Fine-grained GitHub PAT with **Contents: Read and write** permission for `SpEsHuL07/SpEsHuL07-hub` |

*(Optional overrides if you ever change the repo target: `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_PATH` — defaults are baked into `src/index.js`.)*

### Cloudflare Bindings (defined in `wrangler.jsonc`)
- **`ASSETS`** — Serves `./public` static files
- **`PREMIER_KV`** — Workers KV namespace (`cs2-premier-history`) storing `latest` and `history`
- **`AUTH_RATE_LIMITER`** — Rate limiting binding (10 requests / 60s per IP on `/api/github-sync` and `/api/premier-refresh`)
- **Workers Cache** — Enabled (`"cache": { "enabled": true }`) to serve `/api/faceit` and `/api/premier-history` from the edge
- **Web Analytics** — Enabled via Cloudflare's automatic script injection for `speshul07.win`

## Local Testing

1. Create a `.dev.vars` file in the repo root (excluded by `.gitignore`) with your local secrets:
   ```ini
   FACEIT_API_KEY=your_key
   LEETIFY_API_KEY=your_key
   ADMIN_PIN=your_pin
   ADMIN_REFRESH_TOKEN=your_random_token
   GITHUB_TOKEN=your_github_pat
   ```
2. Run a dry-run build or start the local dev server with Wrangler:
   ```bash
   npx wrangler deploy --dry-run
   npx wrangler dev
   ```
3. Verify the local endpoints at `http://localhost:8787/api/faceit` and `http://localhost:8787/api/premier-history`, then open `http://localhost:8787`.

## Deployment (GitHub → Cloudflare Workers)

Pushing to the `main` branch automatically triggers a Cloudflare Workers build and deploy via `npx wrangler deploy`.

1. **Custom Domain:** `speshul07.win` is attached under **Worker → Settings → Domains & Routes**.
2. **Manual Premier Snapshot:** To force an immediate Premier rating poll instead of waiting for the 15-minute cron:
   ```powershell
   Invoke-RestMethod -Method Post -Uri "https://speshul07.win/api/premier-refresh" -Headers @{ "x-refresh-token" = "YOUR_ADMIN_REFRESH_TOKEN" }
   ```
3. **Logs & Observability:** View live Worker logs and scheduled `poll-premier` runs under **Workers & Pages → `speshul07-hub` → Observability / Logs**.

## Troubleshooting

- **GitHub sync fails with HTTP `401` / `403`:** Verify `ADMIN_PIN` matches your Worker Secret, confirm `GITHUB_TOKEN` has **Contents: Read and write** permission for this repository, and check you haven't hit the rate limit (10 attempts/minute).
- **Plain variables disappear after deploy:** Always keep non-secret variables (`FACEIT_NICKNAME`, `STEAM_ID_64`) inside `"vars"` in `wrangler.jsonc` so Wrangler stays in sync across deployments.
- **API responses look stale for a moment:** `/api/faceit` (120s) and `/api/premier-history` (60s) are cached at the edge by Workers Cache.
- **Rate limit returns `429`:** Wait 60 seconds before retrying `/api/github-sync` or `/api/premier-refresh`.