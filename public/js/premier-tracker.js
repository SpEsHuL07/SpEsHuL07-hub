/**
 * Client widget for SpEsHuL07 Hub CS2 Premier history.
 * Reads GET /api/premier-history (backed by Cloudflare Workers KV + scheduled cron)
 * and exposes window.getPremierDeltaForMatch(matchId) for Recent Matches.
 */
(() => {
  const ENDPOINT = "/api/premier-history?limit=250";
  const SPARKLINE_MAX_POINTS = 60;
  const CONTAINER_ID = "premier-history-panel";
  const INITIAL_VISIBLE_ROWS = 5;
  const matchDeltaMap = new Map();
  const premierSeasonCache = new Map();
  let lastPremierData = null;
  let premierSeasonsList = [];
  let selectedPremierSeason = null;
  let premierActiveSeason = null;
  let premierExpanded = false;
  let premierLoadingSeason = false;

  window.__premierHistoryByMatchId = matchDeltaMap;
  window.getPremierDeltaForMatch = (matchId) => {
    if (!matchId) return null;
    const entry = matchDeltaMap.get(String(matchId));
    return entry && typeof entry.delta === "number" ? entry.delta : null;
  };

  function escapeHtml(value) {
    if (typeof window.escapeHtml === "function") return window.escapeHtml(value);
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatMapLabel(rawMap) {
    if (!rawMap || String(rawMap).trim().toLowerCase() === "unknown") return "Rating Snapshot";
    if (typeof window.formatMapName === "function") return window.formatMapName(rawMap);
    return String(rawMap).replace(/^(de|cs)_/i, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function getMapIconHtml(rawMap) {
    if (!rawMap || String(rawMap).trim().toLowerCase() === "unknown") return "";
    if (typeof window.getCS2MapIconUrl !== "function") return "";
    const url = window.getCS2MapIconUrl(rawMap);
    return url
      ? `<img src="${url}" alt="" loading="lazy" onerror="this.style.display='none'" class="w-4 h-4 object-contain shrink-0">`
      : "";
  }

  function getPremierTierColor(rating) {
    if (typeof rating !== "number" || rating <= 0) return "#94a3b8";
    if (rating >= 30000) return "#facc15"; // Gold
    if (rating >= 25000) return "#ef4444"; // Red
    if (rating >= 20000) return "#ec4899"; // Pink
    if (rating >= 15000) return "#a855f7"; // Purple
    if (rating >= 10000) return "#3b82f6"; // Blue
    if (rating >= 5000) return "#38bdf8";  // Light Blue
    return "#94a3b8";                      // Grey
  }

  function formatDelta(val, source = null) {
    if (source === "season_start") return { text: "RECAL", cls: "text-amber-400" };
    if (source === "baseline" || source === true) return { text: "BASE", cls: "text-slate-400" };
    if (typeof val !== "number" || !Number.isFinite(val)) return { text: "—", cls: "text-slate-400" };
    if (val > 0) return { text: `+${val.toLocaleString("en-US")}`, cls: "text-emerald-400" };
    if (val < 0) return { text: `${val.toLocaleString("en-US")}`, cls: "text-rose-400" };
    return { text: "0", cls: "text-slate-400" };
  }

  function formatShortDate(iso) {
    if (!iso) return "—";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    return new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit" });
  }

  function formatRelativeTime(iso) {
    if (typeof window.formatRelativeTime === "function") return window.formatRelativeTime(iso);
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

  function buildSeasonTabsHtml(seasons, activeKey) {
    const list = Array.isArray(seasons) ? seasons : [];
    const tabs = [
      ...list.map((s) => ({ id: s.id, label: s.shortLabel || s.id.toUpperCase(), title: s.label || s.id })),
      { id: "all", label: "ALL", title: "All archived Premier seasons" },
    ];
    if (tabs.length < 2) return "";
    return `
      <div class="flex flex-wrap items-center gap-1" role="tablist" aria-label="Premier season selector">
        ${tabs.map((t) => {
          const isActive = t.id === activeKey;
          const cls = isActive
            ? "bg-violet-500/20 text-violet-300 border-violet-500/45"
            : "bg-purple-50/60 dark:bg-[#110b24]/70 text-slate-500 dark:text-slate-400 border-purple-200/70 dark:border-violet-500/20 hover:border-violet-400/50 hover:text-violet-300";
          return `<button type="button" role="tab" aria-selected="${isActive ? "true" : "false"}" title="${escapeHtml(t.title)}" onclick="selectPremierSeason('${escapeHtml(t.id)}')" class="px-2 py-0.5 rounded-md border font-mono text-[10px] font-bold uppercase transition-colors ${cls}">${escapeHtml(t.label)}</button>`;
        }).join("")}
      </div>`;
  }

  function buildSparklineSvg(history, accentColor) {
    const allValid = Array.isArray(history)
      ? history.filter((p) => p && typeof p.rating === "number" && Number.isFinite(p.rating) && p.rating > 0)
      : [];
    const valid = allValid.slice(-SPARKLINE_MAX_POINTS);
    if (valid.length < 2) {
      return `
        <div class="h-[92px] flex items-center justify-center rounded-xl border border-dashed border-purple-300/60 dark:border-violet-500/25 bg-purple-50/70 dark:bg-[#110b24]/70 font-mono text-[11px] text-slate-400 text-center px-3">
          Waiting for at least 2 rating snapshots to plot trend...
        </div>`;
    }

    const width = 340;
    const height = 92;
    const padX = 8;
    const padY = 12;
    const ratings = valid.map((p) => p.rating);
    const minVal = Math.min(...ratings);
    const maxVal = Math.max(...ratings);
    const range = Math.max(maxVal - minVal, 1);

    const points = valid.map((p, idx) => {
      const x = padX + (idx / (valid.length - 1)) * (width - padX * 2);
      const y = maxVal === minVal
        ? height / 2
        : padY + (1 - (p.rating - minVal) / range) * (height - padY * 2);
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), ...p };
    });

    const linePath = points.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x},${pt.y}`).join(" ");
    const areaPath = `${linePath} L${points[points.length - 1].x},${height - padY} L${points[0].x},${height - padY} Z`;
    const lastPt = points[points.length - 1];
    const hitDots = points.map((pt) => {
      const dTxt = pt.source === "season_start"
        ? " (Recalibration)"
        : pt.source === "baseline"
        ? " (BASE)"
        : (typeof pt.delta === "number" ? ` (${pt.delta > 0 ? "+" : ""}${pt.delta.toLocaleString("en-US")})` : "");
      const mapTxt = pt.map ? ` • ${formatMapLabel(pt.map)}` : "";
      return `<circle cx="${pt.x}" cy="${pt.y}" r="6" fill="transparent"><title>${escapeHtml(pt.rating.toLocaleString("en-US") + dTxt + mapTxt)}</title></circle>`;
    }).join("");

    return `
      <div>
        <svg viewBox="0 0 ${width} ${height}" class="w-full h-auto overflow-visible" role="img" aria-label="CS2 Premier Rating Trend">
          <defs>
            <linearGradient id="premierGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${accentColor}" stop-opacity="0.32" />
              <stop offset="100%" stop-color="${accentColor}" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          <line x1="${padX}" y1="${padY}" x2="${width - padX}" y2="${padY}" stroke="currentColor" stroke-dasharray="3 3" class="text-purple-300/45 dark:text-violet-500/15" />
          <line x1="${padX}" y1="${height - padY}" x2="${width - padX}" y2="${height - padY}" stroke="currentColor" stroke-dasharray="3 3" class="text-purple-300/45 dark:text-violet-500/15" />
          <path d="${areaPath}" fill="url(#premierGrad)" />
          <path d="${linePath}" fill="none" stroke="${accentColor}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx="${lastPt.x}" cy="${lastPt.y}" r="4" fill="${accentColor}" stroke-width="2" class="stroke-white dark:stroke-[#191132]" />
          ${hitDots}
        </svg>
        <div class="flex justify-between font-mono text-[9px] text-slate-400 mt-0.5 px-0.5">
          <span>MIN ${minVal.toLocaleString("en-US")}</span>
          <span>MAX ${maxVal.toLocaleString("en-US")}</span>
        </div>
      </div>`;
  }

  function renderPanel(container, data) {
    const seasons = Array.isArray(data?.seasons) && data.seasons.length > 0 ? data.seasons : premierSeasonsList;
    const currentKey = selectedPremierSeason || data?.selectedSeason || data?.activeSeason || "all";
    const tabsHtml = buildSeasonTabsHtml(seasons, currentKey);
    const activeSeasonObj = seasons.find((s) => s.id === currentKey) || null;
    const isArchivedSeason = data?.seasonStatus === "closed" || data?.rankStatus === "archived";
    const isCalibrating = data?.rankStatus === "calibrating";

    if (!data || (!data.hasData && !isCalibrating)) {
      container.innerHTML = `
        <div class="rounded-2xl border border-purple-200/80 dark:border-violet-500/25 bg-white/80 dark:bg-[#191132]/85 p-5 space-y-3 shadow-sm shadow-purple-950/10">
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono text-xs font-bold uppercase tracking-widest text-violet-500">// CS2 Premier History</span>
            ${isArchivedSeason ? `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-slate-500/15 text-slate-300 border border-slate-400/30 uppercase font-bold shrink-0">Season Archive</span>` : ""}
          </div>
          ${tabsHtml}
          <p class="font-mono text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            ${premierLoadingSeason
              ? "Loading season archive..."
              : currentKey !== "all" && currentKey !== premierActiveSeason
              ? `No snapshots saved for ${escapeHtml(activeSeasonObj?.label || currentKey.toUpperCase())}.`
              : 'No snapshots saved yet. Click <span class="text-violet-400 font-bold">↻ REFRESH</span> (or wait up to 5 min for the scheduled cron) to log your baseline rating.'}
          </p>
        </div>`;
      return;
    }

    const tierColor = isCalibrating ? "#f59e0b" : getPremierTierColor(data.currentRating);
    const allChanges = [...(data.history ?? [])].reverse();
    const lastEntry = allChanges[0] || null;
    const lastD = isCalibrating
      ? { text: "Placements", cls: "text-amber-400" }
      : formatDelta(data.lastChange, lastEntry?.source || (allChanges.length === 1 && data.lastChange === null ? "baseline" : null));
    const d24 = formatDelta(data.delta24h);
    const d7 = formatDelta(data.delta7d);
    const netDeltaVal = typeof data?.summary?.netDelta === "number" ? data.summary.netDelta : null;
    const netD = formatDelta(netDeltaVal);

    const statusBadge = isArchivedSeason
      ? `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-slate-500/15 text-slate-300 border border-slate-400/30 uppercase font-bold shrink-0">Season Archive</span>`
      : isCalibrating
      ? `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 uppercase font-bold shrink-0">Calibrating</span>`
      : data.rankStatus === "unranked_or_expired"
      ? `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 uppercase font-bold shrink-0">Expired</span>`
      : `<span class="font-mono text-[10px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 uppercase font-bold shrink-0">Live • 5m</span>`;

    const headlineText = isCalibrating
      ? "Calibrating"
      : typeof data.currentRating === "number" && data.currentRating > 0
      ? data.currentRating.toLocaleString("en-US")
      : "—";

    const hiddenCount = Math.max(0, allChanges.length - INITIAL_VISIBLE_ROWS);
    const visibleChanges = premierExpanded ? allChanges : allChanges.slice(0, INITIAL_VISIBLE_ROWS);

    const rowsHtml = visibleChanges
      .map((entry) => {
        const dt = formatDelta(entry.delta, entry.source);
        const mapLabel = escapeHtml(formatMapLabel(entry.map));
        const iconHtml = getMapIconHtml(entry.map);
        const scoreLabel = entry.score ? ` <span class="text-slate-400 font-normal">• ${escapeHtml(entry.score)}</span>` : "";
        const recalChip = entry.source === "season_start"
          ? ` <span class="font-mono text-[9px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 uppercase font-bold">Recalibration</span>`
          : "";
        const ratingTxt = typeof entry.rating === "number" && entry.rating > 0 ? entry.rating.toLocaleString("en-US") : "—";
        return `
          <div class="py-2 flex items-center justify-between gap-2 font-mono text-xs border-b border-purple-200/70 dark:border-violet-500/15 last:border-0">
            <div class="flex items-center gap-2 min-w-0">
              ${iconHtml}
              <div class="min-w-0">
                <div class="text-slate-700 dark:text-slate-200 font-semibold truncate">${mapLabel}${scoreLabel}${recalChip}</div>
                <div class="text-[10px] text-slate-400 truncate">${escapeHtml(formatRelativeTime(entry.ts))}</div>
              </div>
            </div>
            <div class="text-right shrink-0">
              <div class="font-bold ${dt.cls}">${dt.text}</div>
              <div class="text-[10px] text-slate-400">${ratingTxt}</div>
            </div>
          </div>`;
      })
      .join("");

    const toggleBtnHtml = hiddenCount > 0
      ? `<button type="button" onclick="togglePremierHistoryExpanded()" class="mt-2 w-full py-2 rounded-xl border border-purple-200/80 dark:border-violet-500/25 bg-purple-50/70 dark:bg-[#110b24]/75 hover:border-violet-400/60 hover:bg-purple-100/70 dark:hover:bg-violet-500/15 font-mono text-[11px] font-bold uppercase tracking-wider text-violet-600 dark:text-violet-300 transition-colors duration-200">${premierExpanded ? "SHOW LESS ↑" : `VIEW MORE (${hiddenCount} MORE) ↓`}</button>`
      : "";

    const rangeNote = activeSeasonObj
      ? `${formatShortDate(activeSeasonObj.startAt)} → ${activeSeasonObj.endAt ? formatShortDate(activeSeasonObj.endAt) : (activeSeasonObj.expectedEndDate ? `~${formatShortDate(activeSeasonObj.expectedEndDate)}` : "Now")}`
      : "";

    const statsGridHtml = isArchivedSeason
      ? `
        <div class="grid grid-cols-3 gap-2 font-mono text-xs">
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">Net Δ</div>
            <div class="font-bold ${netD.cls}">${netD.text}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">Start</div>
            <div class="font-bold text-slate-800 dark:text-slate-200">${data.summary?.start ? data.summary.start.toLocaleString("en-US") : "—"}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">Low</div>
            <div class="font-bold text-slate-800 dark:text-slate-200">${data.lowestRating ? data.lowestRating.toLocaleString("en-US") : "—"}</div>
          </div>
        </div>`
      : `
        <div class="grid grid-cols-3 gap-2 font-mono text-xs">
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">24h Δ</div>
            <div class="font-bold ${d24.cls}">${d24.text}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">7d Δ</div>
            <div class="font-bold ${d7.cls}">${d7.text}</div>
          </div>
          <div class="rounded-xl bg-purple-50/70 dark:bg-[#110b24]/85 border border-purple-200/70 dark:border-violet-500/20 px-2.5 py-2">
            <div class="text-[10px] text-slate-400 uppercase">Low</div>
            <div class="font-bold text-slate-800 dark:text-slate-200">${data.lowestRating ? data.lowestRating.toLocaleString("en-US") : "—"}</div>
          </div>
        </div>`;

    container.innerHTML = `
      <div class="rounded-2xl border border-purple-200/80 dark:border-violet-500/25 bg-white/80 dark:bg-[#191132]/85 p-5 space-y-3.5 shadow-sm shadow-purple-950/10">
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono text-xs font-bold uppercase tracking-widest text-violet-500">// CS2 Premier History</span>
            ${statusBadge}
          </div>
          ${tabsHtml ? `<div class="flex items-center justify-between gap-2 flex-wrap">${tabsHtml}${rangeNote ? `<span class="font-mono text-[9px] text-slate-400">${escapeHtml(rangeNote)}</span>` : ""}</div>` : ""}
        </div>

        <div class="flex items-end justify-between gap-2">
          <div class="min-w-0">
            <div class="font-mono ${isCalibrating ? "text-xl sm:text-2xl" : "text-2xl sm:text-3xl"} font-black tracking-tight leading-none" style="color:${tierColor}">
              ${headlineText}
            </div>
            <div class="font-mono text-xs font-bold mt-1 ${lastD.cls}">${lastD.text}${!isCalibrating && lastD.text !== "BASE" && lastD.text !== "RECAL" && lastD.text !== "—" ? " last" : ""}</div>
          </div>
          <div class="text-right font-mono text-[10px] text-slate-500 dark:text-slate-400 space-y-0.5 shrink-0">
            <div>${isArchivedSeason ? "Matches" : "Polled"}: <span class="text-slate-800 dark:text-slate-200">${isArchivedSeason ? allChanges.length : escapeHtml(formatRelativeTime(data.lastPolledAt))}</span></div>
            <div>Last Δ: <span class="text-slate-800 dark:text-slate-200">${escapeHtml(formatRelativeTime(data.lastChangeAt))}</span></div>
            <div>Peak: <span class="text-violet-500 dark:text-violet-300 font-bold">${data.peakRating ? data.peakRating.toLocaleString("en-US") : "—"}</span></div>
          </div>
        </div>

        ${statsGridHtml}

        ${buildSparklineSvg(data.history, tierColor)}

        <div class="pt-0.5">
          <div class="flex items-center justify-between font-mono text-[10px] uppercase tracking-widest text-slate-400 mb-1">
            <span>${premierExpanded ? `All ${allChanges.length} Changes` : "Past 5 Games"}</span>
            ${hiddenCount > 0 ? `<span>${allChanges.length} total</span>` : ""}
          </div>
          <div>${rowsHtml || `<div class="py-3 font-mono text-[11px] text-slate-400 text-center">No snapshots yet in this season.</div>`}</div>
          ${toggleBtnHtml}
        </div>
      </div>`;
  }

  window.togglePremierHistoryExpanded = () => {
    premierExpanded = !premierExpanded;
    const container = document.getElementById(CONTAINER_ID);
    if (container && lastPremierData) {
      renderPanel(container, lastPremierData);
    }
  };

  function indexMatchDeltas(history) {
    if (!Array.isArray(history)) return;
    for (const entry of history) {
      if (entry?.matchId) {
        matchDeltaMap.set(String(entry.matchId), entry);
      }
    }
  }

  function applyPremierHistoryData(data) {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;

    if (Array.isArray(data?.seasons) && data.seasons.length > 0) {
      premierSeasonsList = data.seasons;
    }
    if (data?.activeSeason) {
      premierActiveSeason = data.activeSeason;
    }
    const dataKey = data?.selectedSeason || data?.activeSeason || "all";
    if (data && typeof data === "object") {
      premierSeasonCache.set(dataKey, data);
    }
    if (!selectedPremierSeason) {
      selectedPremierSeason = dataKey;
    }

    indexMatchDeltas(data?.history);

    // If the user is currently browsing a different season tab, keep showing that cached tab
    const activeDisplay =
      selectedPremierSeason && premierSeasonCache.has(selectedPremierSeason)
        ? premierSeasonCache.get(selectedPremierSeason)
        : data;
    lastPremierData = activeDisplay;

    renderPanel(container, activeDisplay);
    if (typeof window.renderCS2Matches === "function") {
      window.renderCS2Matches();
    }
  }

  window.selectPremierSeason = async (seasonId) => {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;
    const target = String(seasonId || "current").toLowerCase();
    selectedPremierSeason = target;
    premierExpanded = false;

    if (premierSeasonCache.has(target)) {
      lastPremierData = premierSeasonCache.get(target);
      renderPanel(container, lastPremierData);
      return;
    }

    premierLoadingSeason = true;
    renderPanel(container, null);
    try {
      const res = await fetch(`${ENDPOINT}&season=${encodeURIComponent(target)}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      premierSeasonCache.set(target, data);
      if (Array.isArray(data?.seasons) && data.seasons.length > 0) {
        premierSeasonsList = data.seasons;
      }
      indexMatchDeltas(data?.history);
      if (selectedPremierSeason === target) {
        lastPremierData = data;
      }
    } catch (err) {
      container.innerHTML = `
        <div class="rounded-2xl border border-rose-500/30 bg-rose-950/20 p-4 font-mono text-xs text-rose-400">
          Could not load Premier season (${escapeHtml(err.message)}).
        </div>`;
      return;
    } finally {
      premierLoadingSeason = false;
    }
    if (selectedPremierSeason === target && lastPremierData) {
      renderPanel(container, lastPremierData);
    }
  };

  async function loadPremierHistory(bypassCache = false) {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;
    const isBypass = bypassCache === true;
    const seasonParam = selectedPremierSeason ? `&season=${encodeURIComponent(selectedPremierSeason)}` : "";
    try {
      const url = isBypass
        ? `${ENDPOINT}${seasonParam}&refresh=1&_=${Date.now()}`
        : `${ENDPOINT}${seasonParam}`;
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: isBypass ? "no-store" : "default",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      applyPremierHistoryData(data);
    } catch (err) {
      container.innerHTML = `
        <div class="rounded-2xl border border-rose-500/30 bg-rose-950/20 p-4 font-mono text-xs text-rose-400">
          Could not load Premier history (${escapeHtml(err.message)}).
        </div>`;
    }
  }

  window.applyPremierHistoryData = applyPremierHistoryData;
  window.loadPremierHistory = loadPremierHistory;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => loadPremierHistory(false));
  } else {
    loadPremierHistory(false);
  }
})();
