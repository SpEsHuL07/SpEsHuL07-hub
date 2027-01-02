# SpEsHuL07 Hub — Project Context & Handoff (v4.4 → v4.5)

## 1. Overview & Owner Preferences
- **Project:** `SpEsHuL07 Hub` — personal gaming portal, live Discord presence card, CS2 Premier & FACEIT Elo trackers, physical game vault, and TV series tracker.
- **Owner:** `SpEsHuL07` (`@speshul07`), based in Luxembourg (CET/CEST timezone; UI clock shows `LUX`).
- **Aesthetic & UX:** Dark-mode-first purple/slate UI with a light/dark toggle, compact status cards/pills, mobile-friendly. Top bar includes `HOME`, `ADMIN`, and a live weekly CS2 drop reset countdown. Hero displays location/languages (`LUXEMBOURG // EN • FR • TR`), bio, social links, `SERVER` button (`LUXSMP`), live Discord card, and `// SETUP & STATUS`.
- **Working style:** Direct, pragmatic, hands-on, no bloat. Always inspect the actual files in the repo before proposing or writing edits—treat this doc as architecture/handoff context, not verbatim source code.

## 2. Tech Stack & Repo Layout
Hosted as a single **Cloudflare Worker with Static Assets** (`speshul07-hub.workers.dev`, with custom domain e.g. `speshul07.win` planned/optional).

Expected repo layout (verify exact paths in repo):
- `wrangler.jsonc` — Worker config, static asset binding, KV binding (`PREMIER_KV`), rate limiter (`AUTH_RATE_LIMITER`), cron trigger, vars.
- `src/index.js` — Worker router, API endpoints, cron handler, KV read/merge/archive helpers, Admin auth & GitHub sync.
- `public/index.html` — Main hub UI and markup.
- `public/js/premier-tracker.js` — CS2 Premier & FACEIT Elo tracker UI, sparklines, match list, manual refresh logic.
- `public/js/hub-extras.js` — Discord/Lanyard presence handling (`resolveDiscordAsset`, `extractActivitiesList`, `window.__discordIconErr` icon fallback), extra UI features.
- `public/hub-data.json` — Game collection vault & TV series watchlist data (updated via Admin Console → GitHub commit).
- `public/manifest.webmanifest` — PWA manifest.
- `README.md` — Documents endpoints, KV keys/caps/write budget, local testing, troubleshooting.

## 3. Secrets, Bindings & Cloudflare Free-Tier Guardrails
All secrets live in Cloudflare Worker Secrets / env vars—**never hardcode or commit them**:
- **Bindings:** `PREMIER_KV` (Workers KV), `AUTH_RATE_LIMITER` (10 req/min rate limiter for sensitive writes and `?refresh=1`).
- **Secrets / Vars:** `ADMIN_PIN`, GitHub PAT (for committing `hub-data.json`), Leetify API key, FACEIT API key, Steam ID64.
- **Public Discord User ID (Lanyard):** `606544261420154890`

### Free-Tier Limits & Current Usage Snapshot (as of early Jan 2027)
- **Workers Free limits:** 100,000 req/day · **10 ms CPU/invocation** · 128 MB RAM · 50 subrequests/call · resets **00:00 UTC** (01:00 CET winter).
- **Workers KV Free limits:** 100,000 reads/day · **1,000 writes/day** · 1 GB storage · resets **00:00 UTC**.
- **Recent Metrics snapshot:** ~2.14k invocations/24h (2.03k HTTP + 108 cron before full 24h on 5m schedule; full `*/5` = 288/day), **0.0% error rate**, **CPU time P99 at 12 ms** (peaking briefly above the 10 ms soft limit with rollover), **1.77 s wall time P99** (mostly upstream fetch I/O), **16 ms startup P99**.
- **Design rule:** Keep **CPU under 10 ms** (be careful parsing large upstream JSON catalogs on cold isolates) and keep **KV writes low** (target ~96 idle writes/day). Prefer Cloudflare Cache API (`caches.default`) or static/local overrides over extra KV writes.

## 4. Current State: Version `v4.4` (Already Deployed)
Only `wrangler.jsonc`, `src/index.js`, `public/index.html`, `public/js/premier-tracker.js`, and `README.md` changed in v4.4 (`hub-data.json`, `hub-extras.js`, `manifest.webmanifest`, `.gitignore`, and PNGs were untouched).

### FACEIT & Unified Match Archives (`PREMIER_KV`)
- **KV keys:** `latest`, `history`, `faceit_history` (cap **300** matches), `match_history` (cap **250** matches across Premier, FACEIT, Comp, Wingman).
- **Change-gated KV writes:** Only writes archive keys when data actually changes, plus a `latest` heartbeat ~every 15 min (`>= 14 min` threshold to avoid jitter skips) → ~96 writes/day idle.
- **Endpoints:**
  - `GET /api/faceit` — main telemetry payload; hydrates Premier tracker via `window.applyPremierHistoryData`. Supports `?refresh=1` (rate-limited via `AUTH_RATE_LIMITER`, `no-store`, returns `syncMeta.kvWrites`).
  - `GET /api/faceit-history` — archived FACEIT profile + matches (`?limit=1..300`, default `100`, 60s edge cache, supports `?refresh=1`).
  - `GET /api/match-history` — cross-mode archive (`?mode=all|premier|faceit|comp|wingman`, `?limit=1..250`, `?refresh=1`; strips `dbg` strings before KV write, re-attaches in memory for `#debug`).
  - `GET /api/premier-history` — Premier rating history (`premier-tracker.js` fetches up to `250`, sparkline capped at `60` points).
  - `GET /api/github-sync` — Admin Console persistence into `hub-data.json` (protected by `ADMIN_PIN` + `AUTH_RATE_LIMITER`).
- **FACEIT logic:**
  - Recomputes `eloDelta` across the entire merged archive instead of only the latest 30 matches.
  - Seeds live Elo onto the newest match if `stats/v1` hasn't indexed it yet.
  - **Known minor quirk:** Because subsequent merges only fill `null` fields, that provisionally seeded Elo won't get overwritten if `stats/v1` later reports a different/lagged Elo after back-to-back games.
  - Dedupes FACEIT vs. Leetify matches (same map, outcome, score or K/D, within 30 min); upgrades FACEIT-only placeholder rows in place when Leetify catches up; never overwrites numeric FACEIT Elo with Leetify data.
  - UI: 60-point sparkline, amber `Archive • L{level}` badge on KV fallback, row links fall back to FACEIT match room URL if no Leetify match ID.
- **Premier & Leetify logic:**
  - `isValidLeetifyProfile()` guard prevents broken empty `200 OK` responses from marking rank `"unranked_or_expired"`; `profile?.ranks?.premier_rank` added as fallback rating field.
  - UI: `Live • 5m` badge, `X ARCHIVED` badge next to `// Recent Matches`, `KV ARCHIVE (LEETIFY OFFLINE)` status on fallback.
  - Manual `↻ REFRESH` button cycles `↻ SYNCING...` → `✓ UPDATED` / `✓ SYNCED` / `⚠ ARCHIVE` / `WAIT 60S` / `⚠ FAILED`. (Fixed a `DOMContentLoaded` bug where passing `loadPremierHistory` directly would trigger `?refresh=1` on load.)
- **Cron (`wrangler.jsonc`):** Runs `*/5 * * * *` — polls Leetify every **5 min**, FACEIT every **15 min** (`:00`, `:15`, `:30`, `:45` UTC).

### Discord / Lanyard & Other Features
- **Live presence:** Connects via WebSocket (`LIVE VIA LANYARD WS`) to Lanyard for Discord user `606544261420154890`.
- **`hub-extras.js`:** `extractActivitiesList` processes activities (deduping Spotify, mapping `application_id` & `assets.large_image`); `resolveDiscordAsset` handles `mp:external/`, `spotify:`, and `app-assets`; `window.__discordIconErr` handles chained fallback (`data-fallback-src` → hide `<img>`, show category SVG icon).
- **Admin / Content:** Physical game vault & TV series watchlist (TVmaze metadata fetch) edited via Admin Console and committed directly to `hub-data.json`.

## 5. Pending Tasks for `v4.5` (Not Yet Applied!)
Nothing from the previous planning chat has been coded or applied yet. Start here:

### Task A — Fix Missing GTA 6 Icon on Xbox Discord Presence
- **Bug:** CS2 on PC displays its icon fine, but playing **Grand Theft Auto VI** on Xbox shows only the fallback gamepad SVG even though Discord itself shows the logo.
- **Likely causes:**
  1. Console/non-Rich-Presence games often omit `assets.large_image` and send only `application_id` / `name` (Discord's app looks them up in its detectable-apps catalog).
  2. `resolveDiscordAsset` may not handle `mp:app-icons/...` prefixes (falls through to `app-assets`, 404s, triggers `__discordIconErr`).
  3. Unexpected `app-assets` key format.
- **Note on debugging:** Calling `https://api.lanyard.rest/v1/users/606544261420154890` earlier returned `{"error":{"code":"not_found","message":"Route does not exist"},"success":false}` (likely a copy-paste typo/wrap issue; the WebSocket works live). To inspect the exact GTA 6 JSON payload, check `curl` with no trailing chars OR inspect the `INIT_STATE` / `PRESENCE_UPDATE` frames on the `socket` WebSocket in browser DevTools while GTA 6 is running.
- **Planned fix:**
  1. Add `mp:app-icons/` handling (`https://cdn.discordapp.com/${val.slice("mp:".length)}`) and a tiny zero-cost `GAME_ICON_OVERRIDES` map (e.g., `"grand theft auto vi"`) in `hub-extras.js`.
  2. Optionally add a last-resort edge-cached Worker route `GET /api/discord-app-icon?id=...&name=...` querying `https://discord.com/api/v9/applications/detectable` and returning `https://cdn.discordapp.com/app-icons/{id}/{icon}.png?size=256`.
     - **Important guardrails:** Must send a valid `User-Agent` header (Discord can block requests without one), cache the resolved `{ iconUrl }` in `caches.default` (zero KV writes) for 24h+, and watch Worker CPU time (10 ms Free cap) when parsing the catalog.

### Task B — Independent Season Switchers for CS2 Premier & FACEIT Elo Histories
- **Requirement:** Switch between seasons in both Elo graphs & match histories without losing old seasons when calibration/resets happen.
- **Critical context (as of Jan 2, 2027):** Premier and FACEIT use **separate calendars and season numbers**:
  - **CS2 Premier:** S4 (`2026-01-21` → `2026-07-06`), **S5** started `2026-07-08` and officially ends **`2027-01-11`** (exact closing hour unannounced). S6 is expected ~`2027-01-12`–`13` (unconfirmed); CS Rating hides/recalibrates until 10 wins.
  - **FACEIT CS2:** **S10** launched **`2026-12-09`** (verify exact UTC cutoff timestamps for S8/S9/S10 if you include earlier seasons; FACEIT soft-resets Elo with 10 placements on new seasons).
- **Planned architecture (keep idle KV writes at ~96/day):**
  1. Add independent `SEASONS` registries (`premier` and `faceit`) in `src/index.js` driven by match/snapshot timestamps (do not flip `s6` active until Valve actually closes S5).
  2. Freeze closed seasons **once** into cold immutable KV keys (e.g., `premier_season_s5`, `faceit_season_s9`) before rolling caps (`300`/`250`) evict old matches; serve closed seasons with `Cache-Control: public, max-age=86400, immutable`.
  3. Support `?season=current|all|s5|s6|...` on `/api/premier-history`, `/api/faceit-history`, and `/api/match-history`, returning season metadata + summary (`start`, `peak`, `currentOrEnd`, `netDelta`, `wins`, `losses`, `matches`).
  4. **Reset `eloDelta` at season boundaries** (show a `Soft Reset` / `Recalibration` chip instead of subtracting S5 end from S6 placement or S9 end from S10 reset Elo).
  5. **Calibration guard:** While Premier S6 rating is `null`/hidden during placements, display `"Calibrating"` and skip plotting `0` on the sparkline; preserve `isValidLeetifyProfile()` guard.
  6. **Frontend:** Independent pill/dropdown switchers in Premier and FACEIT cards (`premier-tracker.js` + `index.html`) backed by an in-memory JS `Map` cache per `seasonId` for instant toggling, plus a `Season Archive` badge on closed seasons.

### Task C — Optional Polish / Parked Items
- **Known minor fix (optional):** Check the `faceit_history` provisional live Elo overwrite quirk noted above when touching `src/index.js`.
- **Parked for later (do NOT implement yet):** Lanyard built-in KV commands (`/kv`, `/get`, `/set`, `/del`, `/apikey` — public reads, up to 512 keys, 30k chars/value) for ideas like a Discord-editable status banner, remote feature flags, or `LUXSMP` server status pill.

## 6. Agent Rules
- Keep changes minimal and consistent with existing vanilla JS / Worker patterns (no heavy frameworks or unnecessary dependencies).
- Preserve XSS-safe escaping/handlers (`window.__discordIconErr`, sanitized HTML interpolation).
- Do not break existing `PREMIER_KV` keys, `wrangler.jsonc` bindings, or cron gating.
- When changing anything touching KV writes or upstream JSON parsing, explicitly note the Free-tier write/CPU impact.