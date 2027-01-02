# SpEsHuL07 Hub (v4.5)

Personal gaming portal based in Luxembourg (`https://speshul07.win`) — featuring console boot & CFW guides, a physical game vault, TV series tracker, live Discord presence with game icon overrides, live CS2 & Leetify telemetry, **independent CS2 Premier & FACEIT season switchers with cold immutable archives**, **change-gated Workers KV syncing**, and a PIN-protected Admin Console synced to GitHub via **Cloudflare Workers**, **Static Assets**, **Workers KV**, and **Cron Triggers**.

## Project Structure

### Root
- `wrangler.jsonc` — Cloudflare Worker configuration (`ASSETS`, `PREMIER_KV`, `AUTH_RATE_LIMITER`, plain `vars`, Workers Cache, observability, and 5-minute cron trigger)
- `.gitignore` — Prevents local secrets (such as `.dev.vars` or `.env`) from being committed

### Worker Backend (`src/`)
- `src/index.js` — Unified zero-dependency Cloudflare Worker:
  - Routes `/api/*` endpoints directly and serves static assets from `./public` via `env.ASSETS`
  - Maintains independent `PREMIER_SEASONS` and `FACEIT_SEASONS` registries, resets deltas cleanly across season boundaries, marks provisional live FACEIT Elo (`eloProvisional`) so authoritative `stats/v1` Elo can replace it, and freezes closed seasons **once** into immutable KV keys during cron runs
  - Persists Premier rating snapshots, FACEIT match/Elo history, and unified CS2 match history in `env.PREMIER_KV` using **change-gated writes** (only writes keys whose contents changed, plus a ~15-minute `latest` heartbeat)
  - Runs the 5-minute scheduled `poll-premier` job via `scheduled()` (polls Leetify every 5 minutes; polls FACEIT every 15 minutes at `:00`, `:15`, `:30`, `:45` UTC)
  - Falls back to KV archives gracefully if Leetify or FACEIT APIs are temporarily unavailable
  - Serves `/api/discord-app-icon` with Tier 0 static overrides (fixing games like GTA 6 whose detectable catalog entry omits `icon_hash`), Tier 1 `/rpc`, and Tier 2 KV-cached detectable catalog
  - Enforces rate limiting via `env.AUTH_RATE_LIMITER` on `/api/github-sync`, `/api/premier-refresh`, and `/api/faceit?refresh=1`

### Static Site (`public/`)
- `public/index.html` — SpEsHuL07 Hub UI, console guides, physical game vault, TV series view, CS2 match archive & FACEIT Elo dashboard with independent season pill tabs (`S10`, `S9`, `S8`, `S7`, `ALL`), `Soft Reset` chips, cache-bypassing `↻ REFRESH` button, and Admin Console
- `public/hub-data.json` — Site data file storing profile info, status, and vault/guide/TV data (updated via `/api/github-sync` so changes apply for all visitors)
- `public/js/premier-tracker.js` — Premier rating history panel with independent season pill tabs (`S5`, `ALL`), in-memory `Map` cache, `Calibrating` & `Season Archive` states, `Recalibration` chips, 60-point sparkline, delta map (`limit=250`), and instant hydration hook (`window.applyPremierHistoryData`)
- `public/js/hub-extras.js` — Discord/Lanyard presence drawer, TVMaze integration, `mp:app-icons/` / `mp:attachments/` handling, platform-tag stripping, `GAME_ICON_OVERRIDES`, and 3-step XSS-safe icon fallback chain

## API Endpoints & Scheduled Jobs

| Endpoint / Trigger | Method | Cache / Protection | Purpose |
| :--- | :--- | :--- | :--- |
| `/api/faceit` | `GET` | Edge cached (`max-age=120`, `stale-while-revalidate=120`); `max-age=30` when serving archive fallback | Returns live FACEIT Data API v4 & Leetify telemetry merged with KV archives, plus `premierHistory`, `faceitHistoryMeta`, and `syncMeta` (performs change-gated KV writes) |
| `/api/faceit?refresh=1` | `GET` | `no-store`, rate limited (`AUTH_RATE_LIMITER`) | Bypasses edge cache for the UI `↻ REFRESH` button, fetches live upstream data, updates KV only if changed, and returns `syncMeta.kvWrites` |
| `/api/premier-history` | `GET` | Edge cached (`max-age=60`, `stale-while-revalidate=120`); closed seasons `max-age=86400, immutable`; `?refresh=1` uses `no-store` | Reads persisted Premier rating & match history (`?season=current\|all\|s4\|s5`, `?limit=1..500`, default `100`) with `seasons` metadata and `summary` |
| `/api/faceit-history` | `GET` | Edge cached (`max-age=60`, `stale-while-revalidate=120`); closed seasons `max-age=86400, immutable`; `?refresh=1` uses `no-store` | Reads archived FACEIT level, Elo, and up to 300 matches (`?season=current\|all\|s7\|s8\|s9\|s10`, `?limit=1..300`, default `100`) with `seasons` metadata and `summary` |
| `/api/match-history` | `GET` | Edge cached (`max-age=60`, `stale-while-revalidate=120`); closed seasons `max-age=86400, immutable`; `?refresh=1` uses `no-store` | Reads unified cross-mode CS2 match archive (supports `?mode=all\|premier\|faceit\|comp\|wingman`, `?season=all\|current\|<id>`, and `?limit=1..250`, default `250`) |
| `/api/premier-refresh` | `POST` | `no-store`, `x-refresh-token`, rate limited | Forces an immediate Leetify Premier telemetry poll (including `latest` heartbeat write) and updates `PREMIER_KV` |
| `/api/github-sync` | `GET` / `POST` | `GET`: public status · `POST`: `no-store`, `x-admin-pin`, rate limited | Verifies `ADMIN_PIN` and commits `public/hub-data.json` updates via the GitHub Contents API |
| `/api/discord-app-icon` | `GET` / `HEAD` | Edge cached (`max-age=86400` on hit; `3600` on miss; `300` on upstream error) | Redirects to Discord app icons via Tier 0 static overrides, Tier 1 `/applications/{id}/rpc`, and Tier 2 KV-cached detectable catalog fallback |
| `poll-premier` | Cron (`*/5 * * * *`) | Internal Worker trigger | Polls Leetify every 5 minutes and FACEIT every 15 minutes; persists change-gated snapshots and freezes closed seasons once into `PREMIER_KV` |

## Workers KV Storage Layout (`env.PREMIER_KV`)

No new KV namespaces or bindings are needed — v4.5 reuses your existing `PREMIER_KV` (`cs2-premier-history`) namespace:

| KV Key | Cap | Contents | Write Trigger |
| :--- | :--- | :--- | :--- |
| `latest` | 1 object | Current Premier rating, peak/low, `rankStatus` (`ranked`/`calibrating`/`unranked_or_expired`), `activeSeason`, `lastPolledAt` | Rating/match/status change, or ~15-min heartbeat elapsed (`>= 14 min` threshold) |
| `history` | 500 entries | Premier rating snapshots & self-healed match links (tagged with `season`, `source: "season_start"` at boundaries) | New rating snapshot, match attribution, or backfill |
| `faceit_history` | 300 matches | `{ version, level, elo, profileUrl, lastSyncedAt, matches }` (`eloProvisional` cleared once `stats/v1` reports authoritative Elo) | New `matchId`, filled/replaced Elo, recomputed `eloDelta`, or `level`/`elo` change |
| `match_history` | 250 matches | `{ version, lastSyncedAt, matches }` across Premier, FACEIT, Comp, Wingman (`dbg` stripped before storage) | New match, enriched Leetify/FACEIT stats, or `hasBannedPlayer` flip |
| `premier_season_<id>` | 1 per closed season | Frozen immutable snapshot array for a closed CS2 Premier season | Written **once ever** during cron when a closed season has entries |
| `faceit_season_<id>` | 1 per closed season | Frozen immutable match array for a closed FACEIT CS2 season | Written **once ever** during cron when a closed season has entries |
| `discord_detectable_icons_v1` | 1 object (7d TTL) | Compacted Discord detectable app icon catalog | Cache refresh every 7 days |

*Note:* On an idle day with no matches played, change-gating keeps KV writes near **96/day** (`latest` heartbeat only; 0 writes to `history`, `faceit_history`, `match_history`, or already-frozen `*_season_*` keys), well under Cloudflare Workers KV's **1,000 writes/day** free tier.

## Bindings, Variables & Secrets

*(Unchanged from v4.4 — no new variables or secrets required.)*

### Plain Variables (defined in `wrangler.jsonc` → `vars`)
| Variable | Value / Description |
| :--- | :--- |
| `FACEIT_NICKNAME` | Public FACEIT handle (`SpEsHuL07`) |
| `STEAM_ID_64` | Public Steam64 identifier (`76561199036391901`) |
| `PREMIER_RATING` *(optional)* | Manual fallback Premier rating used only if live APIs & KV archives are unavailable (not set by default) |

### Worker Secrets (Cloudflare Dashboard → Settings → Variables and Secrets)
| Secret | Requirement | Description |
| :--- | :--- | :--- |
| `FACEIT_API_KEY` | Required | FACEIT Data API v4 server-side key |
| `LEETIFY_API_KEY` | Required | Leetify Public API v3 key for Premier & match telemetry |
| `ADMIN_PIN` | Required | Server-side Admin Console PIN protecting `/api/github-sync` |
| `ADMIN_REFRESH_TOKEN` | Required for `POST /api/premier-refresh` | Secret passphrase protecting `POST /api/premier-refresh` (`x-refresh-token` header) |
| `GITHUB_TOKEN` | Required for sync | Fine-grained GitHub PAT with **Contents: Read and write** permission for `SpEsHuL07/SpEsHuL07-hub` |

*(Optional overrides if you ever change the repo target: `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_PATH` — defaults are baked into `src/index.js`.)*

### Cloudflare Bindings (defined in `wrangler.jsonc`)
- **`ASSETS`** — Serves `./public` static files
- **`PREMIER_KV`** — Workers KV namespace (`cs2-premier-history`) storing `latest`, `history`, `faceit_history`, `match_history`, and `discord_detectable_icons_v1`
- **`AUTH_RATE_LIMITER`** — Rate limiting binding (10 requests / 60s per IP on `/api/github-sync`, `/api/premier-refresh`, and `/api/faceit?refresh=1`)
- **Workers Cache** — Enabled (`"cache": { "enabled": true }`) to serve `/api/faceit`, `/api/premier-history`, `/api/faceit-history`, and `/api/match-history` from the edge
- **Web Analytics** — Enabled via Cloudflare's automatic script injection for `speshul07.win`

## Local Testing & Verification

1. Create a `.dev.vars` file in the repo root (excluded by `.gitignore`) with your local secrets:
   ```ini
   FACEIT_API_KEY=your_key
   LEETIFY_API_KEY=your_key
   ADMIN_PIN=your_pin
   ADMIN_REFRESH_TOKEN=your_random_token
   GITHUB_TOKEN=your_github_pat
   ```
2. Run a dry-run bundle check and start the local dev server:
   ```bash
   npx wrangler deploy --dry-run
   npx wrangler dev
   ```
3. Verify the endpoints and change-gated KV syncing locally:
   - Hit `http://localhost:8787/api/faceit?refresh=1` once → confirm `syncMeta.kvWrites > 0` on first seed and check `syncMeta.archivedFaceitCount` / `syncMeta.archivedMatchCount`.
   - Hit `http://localhost:8787/api/faceit?refresh=1` a second time immediately → confirm `syncMeta.kvWrites: 0` (change-gating active).
   - Check `http://localhost:8787/api/faceit-history`, `http://localhost:8787/api/match-history?mode=all`, and `http://localhost:8787/api/premier-history?limit=250` → confirm populated archives with no duplicate FACEIT matches.
   - Open `http://localhost:8787` and click `↻ REFRESH` inside CS2 Command → confirm button cycles `↻ SYNCING...` → `✓ UPDATED` or `✓ SYNCED`.

## Deployment (GitHub → Cloudflare Workers)

Pushing to the `main` branch automatically triggers a Cloudflare Workers build and deploy via `npx wrangler deploy`.

1. **Custom Domain:** `speshul07.win` is attached under **Worker → Settings → Domains & Routes**.
2. **Manual Premier Snapshot (CLI):** To force an immediate Premier poll and heartbeat write via secret token:
   ```powershell
   Invoke-RestMethod -Method Post -Uri "https://speshul07.win/api/premier-refresh" -Headers @{ "x-refresh-token" = "YOUR_ADMIN_REFRESH_TOKEN" }
   ```
3. **Logs & Observability:** View live Worker logs and scheduled `poll-premier` runs (including `polledFaceit` and `kvWrites`) under **Workers & Pages → `speshul07-hub` → Observability / Logs**.

## Troubleshooting

- **GitHub sync fails with HTTP `401` / `403`:** Verify `ADMIN_PIN` matches your Worker Secret, confirm `GITHUB_TOKEN` has **Contents: Read and write** permission for this repository, and check you haven't hit the rate limit (10 attempts/minute).
- **UI shows `⚠ ARCHIVE` or `KV ARCHIVE (LEETIFY OFFLINE)`:** One or both upstream APIs timed out or returned an error; the Worker is intentionally serving your last archived snapshot from `PREMIER_KV` until upstream recovers.
- **Refresh button shows `WAIT 60S` (HTTP `429`):** Wait 60 seconds before clicking `↻ REFRESH` again (or retrying `/api/github-sync` / `/api/premier-refresh`).
- **Plain variables disappear after deploy:** Always keep non-secret variables (`FACEIT_NICKNAME`, `STEAM_ID_64`) inside `"vars"` in `wrangler.jsonc` so Wrangler stays in sync across deployments.
- **API responses look stale for a moment:** Un-busted requests are cached at the edge (`/api/faceit`: 120s; history endpoints: 60s). Use `↻ REFRESH` or append `?refresh=1` to bypass the cache.
