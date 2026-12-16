# SpEsHuL07 Hub

Personal gaming portal, console boot & CFW guides, physical game vault, and live CS2 Command & Leetify telemetry dashboard built for GitHub + Netlify.

## Project Files

- `index.html` — Original SpEsHuL07 Hub UI with Admin Console (PIN `2058`) and live FACEIT / Leetify integration
- `netlify/functions/faceit.js` — Serverless backend querying FACEIT Data API v4 & Leetify Public CS API v3
- `netlify.toml` — Netlify publish & serverless functions configuration
- `.env` — Local environment variables (excluded from Git via `.gitignore`)
- `.env.example` — Safe template committed to GitHub

## Local Testing

1. Open a terminal in this folder and install the Netlify CLI (once):
   ```bash
   npm install -g netlify-cli
   ```
2. Open `.env` and add your `FACEIT_API_KEY` (`STEAM_ID_64`, `FACEIT_NICKNAME`, and `LEETIFY_API_KEY` are already configured).
3. Start the local dev server:
   ```bash
   netlify dev
   ```
4. Verify the backend JSON at `http://localhost:8888/.netlify/functions/faceit` and open the full hub at `http://localhost:8888`.

## GitHub + Netlify Deployment

1. Push this folder to GitHub (`.gitignore` prevents `.env` from being uploaded).
2. Import the repository in Netlify (Build command: blank, Publish directory: `.`).
3. Under **Project configuration → Environment variables**, add:
   - `FACEIT_API_KEY`
   - `FACEIT_NICKNAME` (`SpEsHuL07`)
   - `STEAM_ID_64` (`76561199036391901`)
   - `LEETIFY_API_KEY`
4. Trigger a redeploy in Netlify.
