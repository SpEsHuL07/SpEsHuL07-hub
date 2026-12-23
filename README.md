# SpEsHuL07 Hub

Personal gaming portal based in Luxembourg — featuring console boot & CFW guides, a physical game vault, live CS2 & Leetify telemetry, Premier rating history, and a PIN-protected Admin Console synced to GitHub via Netlify Functions & Blobs.

## Project Structure

### Root
- `index.html` — SpEsHuL07 Hub UI, console guides, physical game vault, CS2 match history & telemetry dashboard, and Admin Console
- `hub-data.json` — Root site data file storing profile info, status, and vault/guide data (updated via GitHub sync so changes apply for all visitors)
- `package.json` — Project dependencies for Netlify Functions
- `netlify.toml` — Netlify publish directory (`.`), functions directory (`netlify/functions`), and `esbuild` bundler configuration
- `.env` — Local environment variables (excluded from Git via `.gitignore`)
- `.env.example` — Safe template committed to GitHub
- `.gitignore` — Prevents local secrets (such as `.env`) from being committed

### Frontend JS (`js/`)
- `js/premier-tracker.js` — Premier rating history and telemetry widgets

### Serverless Functions (`netlify/functions/`)
- `faceit.js` — Queries FACEIT Data API v4 & Leetify Public CS API v3
- `github-sync.mjs` — Authenticated GitHub Contents API endpoint (`/api/github-sync`) that commits `hub-data.json` updates server-side without exposing `GITHUB_TOKEN` to the browser
- `poll-premier.mjs` — Scheduled function (every 15 minutes) that polls Leetify and persists Premier rating history in Netlify Blobs
- `premier-history.mjs` — Read endpoint (`/api/premier-history`) serving stored Premier history from Netlify Blobs
- `premier-refresh.mjs` — Manual refresh endpoint (`/api/premier-refresh`) for on-demand Leetify updates

### Shared Helpers (`netlify/lib/`)
- `env.mjs` — Environment variable access helper
- `leetify.mjs` — Leetify API fetching and match normalization utilities
- `premier-store.mjs` — Netlify Blobs storage helper for persisting Premier history

## API Endpoints & Jobs

| Endpoint / Function | Trigger | Purpose |
| :--- | :--- | :--- |
| `/.netlify/functions/faceit` | HTTP | Returns live FACEIT Data API v4 & Leetify telemetry |
| `/api/premier-history` | HTTP | Reads persisted Premier rating & match history from Netlify Blobs |
| `/api/premier-refresh` | HTTP | Triggers an on-demand Leetify telemetry refresh |
| `/api/github-sync` | `POST` | Verifies `ADMIN_PIN` and commits `hub-data.json` updates via the GitHub Contents API |
| `poll-premier` | Scheduled (every 15 min) | Polls Leetify automatically on published deploys only (cannot be called via URL) |

## Environment Variables

| Variable | Requirement | Description |
| :--- | :--- | :--- |
| `FACEIT_API_KEY` | Required (secret) | FACEIT Data API v4 key |
| `FACEIT_NICKNAME` | Required | Public FACEIT handle (`SpEsHuL07`) |
| `STEAM_ID_64` | Required | Public Steam64 identifier (`76561199036391901`) |
| `LEETIFY_API_KEY` | Required (secret) | Leetify API key for Premier & match telemetry |
| `ADMIN_PIN` | Required (secret) | Server-side Admin Console PIN protecting write operations (takes priority over the legacy fallback PIN) |
| `GITHUB_TOKEN` | Required for sync (secret) | Fine-grained GitHub PAT with **Contents: Read and write** permission for this repository |
| `GITHUB_OWNER` | Recommended | Target GitHub owner/username for `github-sync.mjs` |
| `GITHUB_REPO` | Recommended | Target repository name for `github-sync.mjs` |
| `GITHUB_BRANCH` | Recommended | Target branch for `hub-data.json` commits |
| `GITHUB_PATH` | Recommended | File path inside the repo (e.g. `hub-data.json`) |
| `SECRETS_SCAN_OMIT_KEYS` | Optional | Comma-separated list of non-secret keys (e.g. `FACEIT_NICKNAME,STEAM_ID_64`) to exclude from Netlify secret scanning if builds flag public identifiers |

## Local Testing

1. Install project dependencies and the Netlify CLI (global install is only needed once):
   ```bash
   npm install
   npm install -g netlify-cli
   ```
2. Copy `.env.example` to `.env` (or open your existing `.env`) and fill in your API keys, `ADMIN_PIN`, and `GITHUB_TOKEN`.
3. Start the local dev server:
   ```bash
   netlify dev
   ```
4. Verify the backend JSON at `http://localhost:8888/.netlify/functions/faceit` and `http://localhost:8888/api/premier-history`, then open the full hub at `http://localhost:8888`.

## GitHub + Netlify Deployment

1. Push this folder to GitHub (`.gitignore` prevents `.env` from being uploaded).
2. Import the repository in Netlify:
   - **Build command:** blank
   - **Publish directory:** `.` *(also set in `netlify.toml`)*
   - **Functions directory:** `netlify/functions` *(also set in `netlify/toml`)*
3. Under **Project configuration → Environment variables**, add the variables from the table above (individually, via `.env` import, or via `netlify env:import`):
   - Confirm **Scopes** include **Functions** and **Deploy contexts** include **Production** (or all deploy contexts).
   - Mark API keys, `ADMIN_PIN`, and `GITHUB_TOKEN` with **Contains secret values** — never commit secret values to Git.
   - If Netlify's secret scanner blocks a deploy over public identifiers, list those key names in `SECRETS_SCAN_OMIT_KEYS` (e.g., `FACEIT_NICKNAME,STEAM_ID_64`).
4. Trigger a fresh deploy (**Deploys → Trigger deploy → Clear cache and deploy site**). Environment variable updates only take effect after a new build and deploy.
5. Check the **Functions** tab in Netlify to confirm `poll-premier` shows the **Scheduled** badge.

## Troubleshooting

- **GitHub sync fails with HTTP `401` after regenerating `GITHUB_TOKEN`:** Clear any stale token from the Admin Console input field (a manually pasted token overrides the server-side `GITHUB_TOKEN`), verify the fine-grained PAT has **Contents: Read and write** permission for this repo, confirm `GITHUB_TOKEN` is scoped to **Functions** and **Production**, and trigger a fresh deploy.
- **Build fails during secret scanning:** Make sure no API keys or tokens exist in committed files, and exclude non-secret identifiers via `SECRETS_SCAN_OMIT_KEYS`.
- **Scheduled polling isn't updating history:** Scheduled functions only execute automatically on published deploys (not Deploy Previews or branch deploys), with a 30-second execution limit.