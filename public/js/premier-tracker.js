/**
 * Client widget for SpEsHuL07 Hub CS2 Premier history.
 * Reads GET /api/premier-history (backed by Cloudflare Workers KV + scheduled cron)
 * and exposes window.getPremierDeltaForMatch(matchId) for Recent Matches.
 */
(() => {
  const ENDPOINT = "/api/premier-history?limit=60";
  const CONTAINER_ID = "premier-history-panel";
  const matchDeltaMap = new Map();

  window.__premierHistoryByMatchId = matchDeltaMap;
  window.getPremierDeltaForMatch = (matchId) => {
    if (!matchId) return null;
    const entry = matchDeltaMap.get(String(matchId));
    return entry && typeof entry.delta === "number" ? entry.delta : null;
  };

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function getPremierTierColor(rating) {
    if (typeof rating !== "number") return "#94a3b8";
    if (rating >= 30000) return "#facc15"; // Gold
    if (rating >= 25000) return "#ef4444"; // Red
    if (rating >= 20000) return "#ec4899"; // Pink
    if (rating >= 15000) return "#a855f7"; // Purple
    if (rating >= 10000) return "#3b82f6"; // Blue
    if (rating >= 5000) return "#38bdf8";  // Light Blue
    return "#94a3b8";                      // Grey
  }

  function formatDelta(val, isBaseline = false) {
    if (isBaseline) return { text: "BASE", cls: "text-slate-400" };
    if (typeof val !== "number" || !Number.isFinite(val)) return { text: "—", cls: "text-slate-400" };
    if (val > 0) return { text: `+${val.toLocaleString("en-US")}`, cls: "text-emerald-400" };
    if (val < 0) return { text: `${val.toLocaleString("en-US")}`, cls: "text-rose-400" };
    return { text: "0", cls: "text-slate-400" };
  }

  function formatRelativeTime(iso) {
    if (!iso) return "Never";
    const diffMs = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diffMs) || diffMs < 0) return "Just now";
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 48) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  function buildSparklineSvg(history, accentColor) {
    if (!Array.isArray(history) || history.length < 2) {
      return `
        <div class="h-24 flex items-center justify-center rounded-xl border border-dashed border-purple-300/60 dark:border-violet-500/25 bg-purple-50/70 dark:bg-[#110b24]/70 font-mono text-xs text-slate-400">
          Waiting for at least 2 rating snapshots to plot trend...
        </div>`;
    }

    const width = 600;
    const height = 110;
    const padX = 10;
    const padY = 14;
    const ratings = history.map((p) => p.rating);
    const minVal = Math.min(...ratings);
    const maxVal = Math.max(...ratings);
    const range = Math.max(maxVal - minVal, 100);

    const points = history.map((p, idx) => {
      const x = padX + (idx / (history.length - 1)) * (width - padX * 2);
      const y = padY + (1 - (p.rating - minVal) / range) * (height - padY * 2);
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), ...p };
    });

    const linePath = points.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x},${pt.y}`).join(" ");
    const areaPath = `${linePath} L${points[points.length - 1].x},${height - padY} L${points[0].x},${height - padY} Z`;
    const lastPt = points[points.length - 1];

    return `
      <svg viewBox="0 0 ${width} ${height}" class="w-full h-28 overflow-visible" preserveAspectRatio="none" role="img" aria-label="CS2 Premier Rating Trend">
        <defs>
          <linearGradient id="premierGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${accentColor}" stop-opacity="0.32" />
            <stop offset="100%" stop-color="${accentColor}" stop-opacity="0.02" />
          </linearGradient>
        </defs>
        <path d="${areaPath}" fill="url(#premierGrad)" />
        <path d="${linePath}" fill="none" stroke="${accentColor}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />
        <circle cx="${lastPt.x}" cy="${lastPt.y}" r="4.5" fill="${accentColor}" stroke="#191132" stroke-width="2" />
      </svg>`;
  }

  function renderPanel(container, data) {
    if (!data || !data.hasData) {
      container.innerHTML = `
        <div class="rounded-2xl border border-purple-200/80 dark:border-violet-500/25 bg-white/80 dark:bg-[#191132]/85 p-6 space-y-2 shadow-sm shadow-purple-950/10">
          <div class="font-mono text-xs font-bold uppercase tracking-widest text-violet-500">// CS2 Premier History</div>
          <p class="text-sm text-slate-600 dark:text-slate-300">No snapshots saved yet. Trigger <code class="font-mono text-xs text-violet-400">/api/premier-refresh</code> once (or wait up to 15 min for the scheduled Cloudflare Worker cron) to log your baseline rating.</p>
        </div>`;
      return;
    }

    const tierColor = getPremierTierColor(data.currentRating);
    const lastD = formatDelta(data.lastChange, data.history?.length === 1 && data.lastChange === null);
    const d24 = formatDelta(data.delta24h);
    const d7 = formatDelta(data.delta7d);
    const statusBadge =
      data.rankStatus === "unranked_or_expired"
        ? `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 uppercase">Expired / Unplaced</span>`
        : `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 uppercase">Live • 15m Poll</span>`;

    const recentChanges = [...(data.history ?? [])].slice(-6).reverse();
    const rowsHtml = recentChanges
      .map((entry) => {
        const dt = formatDelta(entry.delta, entry.source === "baseline");
        const mapLabel = entry.map ? escapeHtml(entry.map.replace(/^(de|cs)_/i, "").toUpperCase()) : "—";
        const scoreLabel = entry.score ? escapeHtml(entry.score) : "";
        return `
          <div class="flex items-center justify-between py-1.5 text-xs font-mono border-b border-purple-200/70 dark:border-violet-500/15 last:border-0">
            <div class="flex items-center gap-3 min-w-0">
              <span class="text-slate-400 w-16 shrink-0">${escapeHtml(formatRelativeTime(entry.ts))}</span>
              <span class="font-bold text-slate-900 dark:text-white shrink-0">${entry.rating.toLocaleString("en-US")}</span>
              <span class="text-slate-500 dark:text-slate-400 truncate">${mapLabel}${scoreLabel ? ` · ${scoreLabel}` : ""}</span>
            </div>
            <span class="font-bold shrink-0 ${dt.cls}">${dt.text}</span>
          </div>`;
      })
      .join("");

    container.innerHTML = `
      <div class="rounded-2xl border border-purple-200/80 dark:border-violet-500/25 bg-white/80 dark:bg-[#191132]/85 p-6 sm:p-7 space-y-4 shadow-sm shadow-purple-950/10">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="font-mono text-xs font-bold uppercase tracking-widest text-violet-500">// CS2 Premier History</span>
              ${statusBadge}
            </div>
            <div class="flex items-baseline gap-3">
              <span class="font-mono text-3xl sm:text-4xl font-black tracking-tight" style="color:${tierColor}">
                ${typeof data.currentRating === "number" ? data.currentRating.toLocaleString("en-US") : "—"}
              </span>
              <span class="font-mono text-sm font-bold ${lastD.cls}">${lastD.text}${lastD.text !== "BASE" && lastD.text !== "—" ? " last" : ""}</span>
            </div>
          </div>
          <div class="text-right font-mono text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
            <div>Polled: <span class="text-slate-800 dark:text-slate-200">${escapeHtml(formatRelativeTime(data.lastPolledAt))}</span></div>
            <div>Last Δ: <span class="text-slate-800 dark:text-slate-200">${escapeHtml(formatRelativeTime(data.lastChangeAt))}</span></div>
            <div>Peak: <span class="text-violet-500 dark:text-violet-300 font-bold">${data.peakRating ? data.peakRating.toLocaleString("en-US") : "—"}</span></div>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2.5 font-mono text-xs">
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-3 py-2">
            <div class="text-[10px] text-slate-400 uppercase">24h Δ</div>
            <div class="font-bold ${d24.cls}">${d24.text}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-3 py-2">
            <div class="text-[10px] text-slate-400 uppercase">7d Δ</div>
            <div class="font-bold ${d7.cls}">${d7.text}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-3 py-2">
            <div class="text-[10px] text-slate-400 uppercase">Low</div>
            <div class="font-bold text-slate-800 dark:text-slate-200">${data.lowestRating ? data.lowestRating.toLocaleString("en-US") : "—"}</div>
          </div>
        </div>

        ${buildSparklineSvg(data.history, tierColor)}

        <div class="pt-1">
          <div class="font-mono text-[10px] uppercase tracking-widest text-slate-400 mb-1.5">Recent Rating Changes</div>
          <div>${rowsHtml}</div>
        </div>
      </div>`;
  }

  async function loadPremierHistory() {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;
    try {
      const res = await fetch(ENDPOINT, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      matchDeltaMap.clear();
      if (Array.isArray(data?.history)) {
        for (const entry of data.history) {
          if (entry?.matchId) {
            matchDeltaMap.set(String(entry.matchId), entry);
          }
        }
      }

      renderPanel(container, data);
      if (typeof window.renderCS2Matches === "function") {
        window.renderCS2Matches();
      }
    } catch (err) {
      container.innerHTML = `
        <div class="rounded-2xl border border-rose-500/30 bg-rose-950/20 p-4 font-mono text-xs text-rose-400">
          Could not load Premier history (${escapeHtml(err.message)}).
        </div>`;
    }
  }

  window.loadPremierHistory = loadPremierHistory;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadPremierHistory);
  } else {
    loadPremierHistory();
  }
})();
