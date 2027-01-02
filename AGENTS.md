# SpEsHuL07 Hub — Project Context & Handoff (v4.5)

## 1. Overview & Owner Preferences
- **Project:** `SpEsHuL07 Hub` — personal gaming portal (`https://speshul07.win`), live Discord presence card, CS2 Premier & FACEIT Elo trackers with independent season switchers, physical game vault, console CFW guides, and TV series tracker.
- **Owner:** `SpEsHuL07` (`@speshul07`), based in Luxembourg (CET/CEST timezone; UI clock shows `LUX`).
- **Aesthetic & UX:** Dark-mode-first purple/slate UI with a light/dark toggle, compact status cards/pills, mobile-friendly. Top bar includes `HOME`, `ADMIN`, and a live weekly CS2 drop reset countdown.
- **Working style:** Direct, pragmatic, hands-on, no bloat. Always inspect the actual files in the repo before proposing or writing edits.

## 2. Tech Stack & Repo Layout
Hosted as a single **Cloudflare Worker with Static Assets** (`speshul07.win`, `"compatibility_date": "2026-12-26"`, `"cache": { "enabled": true }`, `"observability": { "enabled": true }`).

- `wrangler.jsonc` — Worker config, static asset binding (`ASSETS`, `run_worker_first: ["/api/*"]`), KV binding (`PREMIER_KV`), rate limiter (`AUTH_RATE_LIMITER`), cron trigger (`*/5 * * * *`), plain vars (`FACEIT_NICKNAME`, `STEAM_ID_64`).
- `src/index.js` — Worker router, API endpoints, cron handler, KV read/merge/archive helpers, independent season registries + cold archive freezing, Discord icon endpoint (Tier 0 overrides + Tier 1 `/rpc` + Tier 2 detectable catalog), Admin auth & GitHub sync.
- `public/index.html` — Main hub UI, CS2 Command, independent FACEIT season pill tabs (`faceitSeasonCache`, `Soft Reset` chips), TV Series Vault, Console Guides, Physical Game Vault, and Admin Console.
- `public/js/premier-tracker.js` — CS2 Premier tracker UI, independent season pill tabs (`premierSeasonCache`), `Calibrating` / `Season Archive` states, `Recalibration` chips, 60-point sparkline, delta map (`limit=250`).
- `public/js/hub-extras.js` — Discord/Lanyard presence handling (`GAME_ICON_OVERRIDES`, `mp:app-icons/` & `mp:attachments/` support, platform-tag stripping, 3-step `window.__discordIconErr` fallback), TVMaze integration.
- `public/hub-data.json` — Profile, CS2 config, game collection vault, TV series watchlist, and console overrides (updated via Admin Console → `POST /api/github-sync`).
- `public/manifest.webmanifest` — PWA manifest.
- `README.md` — Documents v4.5 endpoints, KV keys/caps/write budget, local testing, troubleshooting.

## 3. Secrets, Bindings & Cloudflare Free-Tier Guardrails
All secrets live in Cloudflare Worker Secrets / env vars — **never hardcode or commit them**:
- **Bindings:** `PREMIER_KV` (Workers KV), `AUTH_RATE_LIMITER` (10 req/60s per IP on `/api/github-sync`, `/api/premier-refresh`, and `/api/faceit?refresh=1`).
- **Plain vars (`wrangler.jsonc`):** `FACEIT_NICKNAME` (`SpEsHuL07`), `STEAM_ID_64` (`76561199036391901`), optional `PREMIER_RATING`.
- **Secrets:** `FACEIT_API_KEY`, `LEETIFY_API_KEY`, `ADMIN_PIN`, `ADMIN_REFRESH_TOKEN`, `GITHUB_TOKEN`.
- **Public Discord User ID (Lanyard):** `606544261420154890`

### Free-Tier Limits & Design Guardrails
- **Workers Free:** 100k req/day · **10 ms CPU/invocation** · 128 MB RAM · 50 subrequests/call · resets 00:00 UTC.
- **Workers KV Free:** 100k reads/day · **1,000 writes/day** · 1 GB storage · resets 00:00 UTC.
- **Design rule:** Keep CPU under 10 ms (note: cold parsing of Discord's 25k-entry `/v10/applications/detectable` catalog can briefly spike CPU P99 to ~12 ms — prefer static overrides & edge cache) and keep idle KV writes near **~96/day**.

## 4. Current State: Version `v4.5`
- **Endpoints (`src/index.js`):**
  - `GET /api/faceit` — main telemetry payload (`?refresh=1` rate-limited, `no-store`, returns `syncMeta.kvWrites`, `premierHistory`, `faceitHistoryMeta`).
  - `GET /api/premier-history` — `?season=current|all|s4|s5`, `?limit=1..500` (default `100`). Closed seasons cached `max-age=86400, immutable`.
  - `GET /api/faceit-history` — `?season=current|all|s7|s8|s9|s10`, `?limit=1..300` (default `100`). Closed seasons cached `max-age=86400, immutable`.
  - `GET /api/match-history` — `?mode=all|premier|faceit|comp|wingman`, `?season=all|current|<id>`, `?limit=1..250` (default `250`).
  - `POST /api/premier-refresh` — protected by `ADMIN_REFRESH_TOKEN` (`x-refresh-token`) + `AUTH_RATE_LIMITER`; forces immediate Leetify poll & heartbeat write.
  - `GET / POST /api/github-sync` — `GET` returns unauthenticated config status; `POST` commits `public/hub-data.json` (protected by `ADMIN_PIN` + `AUTH_RATE_LIMITER`).
  - `GET / HEAD /api/discord-app-icon` — Discord **v10** app icon redirector: Tier 0 static overrides (`DISCORD_ICON_OVERRIDES_BY_ID` / `_BY_NAME`), Tier 1 `/v10/applications/{id}/rpc`, Tier 2 compacted `/v10/applications/detectable` cached in KV key `discord_detectable_icons_v1` (7d TTL).
- **KV keys (`PREMIER_KV`):** `latest`, `history` (cap 500), `faceit_history` (cap 300), `match_history` (cap 250, `dbg` stripped), `premier_season_<id>` (cold immutable, written once in cron), `faceit_season_<id>` (cold immutable, written once in cron), `discord_detectable_icons_v1` (7d TTL).
- **Cron (`*/5 * * * *`):** `runPollPremier` polls Leetify every 5 min (and merges `match_history` if changed), polls FACEIT every 15 min (`:00/:15/:30/:45` UTC), and runs one-time `maybeFreezeClosedSeasons` checks for closed seasons.
- **v4.5 fixes applied:**
  1. **GTA 6 Xbox Discord icon:** Verified live root cause — Discord's `/v10/applications/detectable` includes `Grand Theft Auto VI` (`1445160676522856458`) with `icon_hash: null`, and Workers egress `/rpc` returned an error (`404`, `max-age=300`). Fixed via verified official CDN icon override (`https://cdn.discordapp.com/app-icons/1445160676522856458/251322eb2a778edc62ecce8d791e3701.png?size=128`) in both `hub-extras.js` and `src/index.js`, `mp:app-icons/` & `mp:attachments/` support, platform-tag stripping, and 3-step `window.__discordIconErr` fallback chain.
  2. **Independent Premier & FACEIT season switchers:** Separate `PREMIER_SEASONS` (`s4`, `s5` active; `s6` commented until Valve closes S5) and `FACEIT_SEASONS` (`s7`, `s8`, `s9`, `s10` active). Boundary-safe deltas (`Recalibration` / `Soft Reset` chips), Premier `Calibrating` guard, one-time cold season freezing in cron, compact pill tabs + client-side `Map` caches in both cards.
  3. **Provisional live FACEIT Elo fix:** Seeded live Elo on `merged[0]` is marked `eloProvisional: true` so a later authoritative `stats/v1` Elo can overwrite it and clear the flag.

## 5. Operational Notes / Parked Items
- **When Valve launches CS2 Premier S6:** In `src/index.js` → `PREMIER_SEASONS`, set `s5.endAt` to the closing UTC timestamp, set `s5.status = "closed"`, and uncomment `s6` with `status: "active"`. Cron will automatically freeze `premier_season_s5` once.
- **Parked for later (do NOT implement unasked):** Lanyard built-in KV commands (`/kv`, `/get`, `/set`, `/del`, `/apikey`) for remote status banners / `LUXSMP` server pill.

## 6. Agent Rules
- Keep changes minimal and consistent with existing vanilla JS / Worker patterns (no heavy frameworks or unnecessary dependencies).
- Preserve XSS-safe escaping/handlers (`window.__discordIconErr`, sanitized HTML interpolation).
- Do not break existing `PREMIER_KV` keys, `wrangler.jsonc` bindings, or cron gating.
- When changing anything touching KV writes or upstream JSON parsing, explicitly note the Free-tier write/CPU impact.