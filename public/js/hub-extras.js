/**
 * SpEsHuL07 Hub — v4 Extras
 *  1. Live Discord Presence via Lanyard (WebSocket + REST fallback, always-visible profile card,
 *     hover/tap drawer for extra activities, /api/discord-app-icon game icon lookup,
 *     live progress bar & "X min left" / elapsed timers)
 *  2. TV Series Vault (2:3 TVmaze posters, Currently Watching spotlight on Portal,
 *     Watched grid with search & sort)
 *  3. Admin -> TV Series Manager (zero-edit TVmaze auto-fetch, bulk missing-cover fetcher
 *     with 600ms pacing + 429 backoff, "Wrong show?" disambiguator picker)
 */
(() => {
  const DEFAULT_DISCORD_ID = "606544261420154890";
  const LANYARD_WS_URL = "wss://api.lanyard.rest/socket";
  const LANYARD_REST_BASE = "https://api.lanyard.rest/v1/users/";
  const DISCORD_ICON_API_BASE = "/api/discord-app-icon";
  const TVMAZE_BASE = "https://api.tvmaze.com";

  // ---------------------------------------------------------------------------
  // Shared Utilities
  // ---------------------------------------------------------------------------
  function esc(val) {
    if (typeof window.escapeHtml === "function") return window.escapeHtml(val);
    return String(val ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function toHttps(url) {
    if (!url || typeof url !== "string") return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("http://")) return "https://" + trimmed.slice(7);
    if (trimmed.startsWith("https://")) return trimmed;
    return null;
  }

  function stripHtml(raw) {
    if (!raw) return "";
    const txt = String(raw).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return txt.length > 220 ? txt.slice(0, 217).trimEnd() + "…" : txt;
  }

  function parseDiscordUserId(discordUrl) {
    const match = String(discordUrl || "").match(/\b(\d{17,20})\b/);
    return match ? match[1] : DEFAULT_DISCORD_ID;
  }

  // Expose live currentHubData accessor safely (let currentHubData isn't a window property in classic scripts,
  // so we read/write via closure helpers or bridge directly on global scope)
  function readHubData() {
    try {
      // eslint-disable-next-line no-undef
      if (typeof currentHubData !== "undefined" && currentHubData) return currentHubData;
    } catch (_) {}
    return window.currentHubData || { tvShows: [], profile: {} };
  }

  function getShowsList() {
    const hd = readHubData();
    if (!Array.isArray(hd.tvShows)) hd.tvShows = [];
    return hd.tvShows;
  }

  function markDraftDirtyLocally() {
    try {
      const hd = readHubData();
      if (typeof LS_KEYS !== "undefined" && LS_KEYS.localDraft) {
        localStorage.setItem(LS_KEYS.localDraft, JSON.stringify(hd));
        if (LS_KEYS.localDraftDirty) {
          localStorage.setItem(LS_KEYS.localDraftDirty, "true");
        }
      }
    } catch (_) {}
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------------------------------------------------------------------------
  // 1. LIVE DISCORD PRESENCE (Lanyard WebSocket + REST Fallback)
  // ---------------------------------------------------------------------------
  let activeDiscordId = DEFAULT_DISCORD_ID;
  let lanyardWs = null;
  let lanyardHeartbeat = null;
  let lanyardReconnectTimer = null;
  let lanyardReconnectDelay = 2000;
  let lanyardDestroyed = false;
  let latestPresence = null;
  let lanyardNotMonitored = false;
  let discordCardPinned = false;
  let discordHovering = false;
  let discordHoverTimer = null;
  let discordHasExtras = false;

  const STATUS_META = {
    online:  { label: "Online",         dot: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400", ring: "ring-emerald-500/40", hoverBorder: "hover:border-emerald-500/45" },
    idle:    { label: "Idle",           dot: "bg-amber-400",   text: "text-amber-600 dark:text-amber-400",     ring: "ring-amber-400/40",   hoverBorder: "hover:border-amber-400/45" },
    dnd:     { label: "Do Not Disturb", dot: "bg-rose-500",    text: "text-rose-600 dark:text-rose-400",       ring: "ring-rose-500/40",    hoverBorder: "hover:border-rose-500/45" },
    offline: { label: "Offline",        dot: "bg-slate-400",   text: "text-slate-500 dark:text-slate-400",     ring: "ring-slate-400/30",   hoverBorder: "hover:border-slate-400/40" },
  };

  const DISCORD_MARK_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" class="w-5 h-5 text-white"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>`;

  function getActivityFallbackSvg(type) {
    if (Number(type) === 2) {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="w-6 h-6 text-emerald-500 dark:text-emerald-400"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    }
    if (Number(type) === 3 || Number(type) === 1) {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="w-6 h-6 text-fuchsia-500 dark:text-fuchsia-400"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>`;
    }
    // Gamepad fallback for Playing / Competing / default
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="w-6 h-6 text-[#5865F2] dark:text-indigo-300"><line x1="6" y1="12" x2="10" y2="12"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="15" y1="13" x2="15.01" y2="13"/><line x1="18" y1="11" x2="18.01" y2="11"/><rect x="2" y="6" width="20" height="12" rx="4"/></svg>`;
  }

  // Zero-cost icon overrides for games whose Discord detectable catalog entry omits icon_hash
  // or whose /rpc lookup is blocked from Workers egress (verified HTTP 200 on Discord CDN).
  const GAME_ICON_OVERRIDES = {
    "grand theft auto vi": "https://cdn.discordapp.com/app-icons/1445160676522856458/251322eb2a778edc62ecce8d791e3701.png?size=128",
    "gta vi": "https://cdn.discordapp.com/app-icons/1445160676522856458/251322eb2a778edc62ecce8d791e3701.png?size=128",
    "gta 6": "https://cdn.discordapp.com/app-icons/1445160676522856458/251322eb2a778edc62ecce8d791e3701.png?size=128",
  };
  const GAME_ID_ICON_OVERRIDES = {
    "1445160676522856458": "https://cdn.discordapp.com/app-icons/1445160676522856458/251322eb2a778edc62ecce8d791e3701.png?size=128",
  };

  function stripPlatformSuffix(raw) {
    return String(raw || "")
      .replace(/\s*\((?:xbox(?:\s+series\s+x\s*\|?\s*s|\s+one)?|ps[45]|playstation\s*[45]|pc|steam|windows|mac|linux|switch(?:\s*2)?)\)\s*$/i, "")
      .trim();
  }

  function normalizeActivityGameName(raw) {
    return stripPlatformSuffix(raw)
      .toLowerCase()
      .replace(/[™®©]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function lookupGameIconOverride(appId, name, type) {
    const cleanId = appId ? String(appId).trim() : "";
    if (cleanId && Object.prototype.hasOwnProperty.call(GAME_ID_ICON_OVERRIDES, cleanId)) {
      return GAME_ID_ICON_OVERRIDES[cleanId];
    }
    const isGameLike = Number(type) === 0 || Number(type) === 5;
    if (isGameLike && name) {
      const norm = normalizeActivityGameName(name);
      if (norm && Object.prototype.hasOwnProperty.call(GAME_ICON_OVERRIDES, norm)) {
        return GAME_ICON_OVERRIDES[norm];
      }
    }
    return null;
  }

  // XSS-safe chained fallback handler (reads URLs from data attributes, never inline JS strings)
  window.__discordIconErr = (img) => {
    if (!img) return;
    const next1 = img.getAttribute("data-fallback-src");
    if (next1 && img.getAttribute("data-fb-tried") !== "1") {
      img.setAttribute("data-fb-tried", "1");
      img.src = next1;
      return;
    }
    const next2 = img.getAttribute("data-fallback-src2");
    if (next2 && img.getAttribute("data-fb-tried2") !== "1") {
      img.setAttribute("data-fb-tried2", "1");
      img.src = next2;
      return;
    }
    img.classList.add("hidden");
    const box = img.nextElementSibling;
    if (box) box.classList.remove("hidden");
  };

  function getActivityVerb(type) {
    switch (Number(type)) {
      case 0: return "Playing";
      case 1: return "Streaming";
      case 2: return "Listening to";
      case 3: return "Watching";
      case 5: return "Competing in";
      default: return "Active in";
    }
  }

  function resolveDiscordAsset(assetVal, appId) {
    if (!assetVal || typeof assetVal !== "string") return null;
    if (assetVal.startsWith("mp:external/")) {
      return `https://media.discordapp.net/external/${assetVal.slice("mp:external/".length)}`;
    }
    if (assetVal.startsWith("mp:app-icons/") || assetVal.startsWith("mp:attachments/")) {
      return `https://cdn.discordapp.com/${assetVal.slice("mp:".length)}`;
    }
    if (assetVal.startsWith("mp:")) {
      // Unknown mp: prefix would 404 under /app-assets/; let override/API fallback handle it
      return null;
    }
    if (assetVal.startsWith("spotify:")) {
      return `https://i.scdn.co/image/${assetVal.slice("spotify:".length)}`;
    }
    if (/^https?:\/\//.test(assetVal)) return toHttps(assetVal);
    if (appId) {
      return `https://cdn.discordapp.com/app-assets/${encodeURIComponent(appId)}/${encodeURIComponent(assetVal)}.png`;
    }
    return null;
  }

  function buildAppIconFallbackUrl(appId, name, type) {
    const cleanId = appId ? String(appId).trim() : "";
    const validId = /^\d{15,22}$/.test(cleanId) ? cleanId : "";
    const isGameLike = Number(type) === 0 || Number(type) === 5;
    const params = new URLSearchParams();
    if (validId) params.set("id", validId);
    // Only use game-name lookup for Playing/Competing so non-game titles (e.g., movies on Nuvio) never mismatch
    if (isGameLike && name) {
      const cleanName = stripPlatformSuffix(name).slice(0, 100);
      if (cleanName) params.set("name", cleanName);
    }
    const qs = params.toString();
    return qs ? `${DISCORD_ICON_API_BASE}?${qs}` : null;
  }

  function getDiscordAvatarUrl(user) {
    if (!user || !user.id) return null;
    if (user.avatar) {
      const ext = user.avatar.startsWith("a_") ? "gif" : "png";
      return `https://cdn.discordapp.com/avatars/${encodeURIComponent(user.id)}/${encodeURIComponent(user.avatar)}.${ext}?size=128`;
    }
    const idx = (() => {
      try {
        return Number((BigInt(user.id) >> 22n) % 6n);
      } catch (_) {
        return 0;
      }
    })();
    return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
  }

  function formatClock(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function formatRemainingShort(ms) {
    const clamped = Math.max(0, ms);
    const totalMins = Math.floor(clamped / 60000);
    const secs = Math.floor((clamped % 60000) / 1000);
    if (totalMins >= 60) {
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      return `${h}h ${m}m left`;
    }
    if (totalMins >= 10) return `${totalMins}m left`;
    if (totalMins >= 1) return `${totalMins}m ${secs}s left`;
    return `${secs}s left`;
  }

  function formatRemainingLong(ms) {
    const clamped = Math.max(0, ms);
    const totalMins = Math.ceil(clamped / 60000);
    if (totalMins >= 60) {
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      return `${h}h ${m}m left`;
    }
    if (totalMins <= 1) return `${Math.max(0, Math.floor(clamped / 1000))}s left`;
    return `${totalMins} min left`;
  }

  function extractActivitiesList(presence) {
    if (!presence) return { customStatus: null, items: [] };
    const rawActs = Array.isArray(presence.activities) ? presence.activities : [];
    let customStatus = null;
    const items = [];

    for (const act of rawActs) {
      if (!act) continue;
      if (act.type === 4) {
        const emoji = act.emoji?.name ? (act.emoji.id ? "" : act.emoji.name + " ") : "";
        const text = (act.state || "").trim();
        if (emoji || text) customStatus = `${emoji}${text}`.trim();
        continue;
      }
      // Deduplicate Spotify activity if we render the richer presence.spotify object below
      if (presence.listening_to_spotify && presence.spotify && (act.id === "spotify:1" || (act.type === 2 && act.name === "Spotify"))) {
        continue;
      }
      const actName = act.name || "Activity";
      const appId = act.application_id ? String(act.application_id).trim() : null;
      const largeImage = resolveDiscordAsset(act.assets?.large_image, appId);
      const iconOverrideUrl = lookupGameIconOverride(appId, actName, act.type);
      const iconFallbackUrl = buildAppIconFallbackUrl(appId, actName, act.type);

      items.push({
        key: `${act.type}-${appId || actName}`,
        type: act.type,
        verb: getActivityVerb(act.type),
        name: actName,
        applicationId: appId,
        details: act.details || null,
        state: act.state || null,
        largeImage,
        iconOverrideUrl,
        iconFallbackUrl,
        largeText: act.assets?.large_text || null,
        smallImage: resolveDiscordAsset(act.assets?.small_image, appId),
        smallText: act.assets?.small_text || null,
        start: typeof act.timestamps?.start === "number" ? act.timestamps.start : null,
        end: typeof act.timestamps?.end === "number" ? act.timestamps.end : null,
        accent: act.type === 3 ? "bg-fuchsia-500" : act.type === 1 ? "bg-purple-500" : act.type === 2 ? "bg-emerald-500" : "bg-violet-500",
        labelColor: act.type === 3 ? "text-fuchsia-600 dark:text-fuchsia-400" : act.type === 1 ? "text-purple-600 dark:text-purple-400" : act.type === 2 ? "text-emerald-600 dark:text-emerald-400" : "text-indigo-600 dark:text-indigo-400",
        isSpotify: false,
      });
    }

    if (presence.listening_to_spotify && presence.spotify) {
      const sp = presence.spotify;
      items.unshift({
        key: `spotify-${sp.track_id || sp.song}`,
        type: 2,
        verb: "Listening to",
        name: sp.song || "Spotify",
        applicationId: null,
        details: sp.artist ? String(sp.artist).replace(/;\s*/g, ", ") : null,
        state: sp.album || null,
        largeImage: toHttps(sp.album_art_url) || null,
        iconOverrideUrl: null,
        iconFallbackUrl: null,
        largeText: sp.album || "Spotify",
        smallImage: null,
        smallText: null,
        start: typeof sp.timestamps?.start === "number" ? sp.timestamps.start : null,
        end: typeof sp.timestamps?.end === "number" ? sp.timestamps.end : null,
        accent: "bg-[#1DB954]",
        labelColor: "text-[#1DB954]",
        isSpotify: true,
        trackUrl: sp.track_id ? `https://open.spotify.com/track/${encodeURIComponent(sp.track_id)}` : null,
      });
    }

    // Priority order for main slot: Watching -> Streaming -> Playing -> Listening -> Competing
    const rank = (t) => (t === 3 ? 0 : t === 1 ? 1 : t === 0 ? 2 : t === 2 ? 3 : 4);
    items.sort((a, b) => rank(a.type) - rank(b.type));

    return { customStatus, items };
  }

  function renderActivityCard(act, now) {
    const hasRange = act.start && act.end && act.end > act.start;
    const pct = hasRange ? Math.max(0, Math.min(100, ((now - act.start) / (act.end - act.start)) * 100)) : 0;

    // Deduplicate redundant details/state lines (e.g. Nuvio sending show title as both name and details)
    const nameNorm = String(act.name || "").trim().toLowerCase();
    const detailsText = act.details && String(act.details).trim().toLowerCase() !== nameNorm
      ? String(act.details).trim()
      : "";
    const detailsNorm = detailsText.toLowerCase();
    const stateText = act.state &&
      String(act.state).trim().toLowerCase() !== nameNorm &&
      String(act.state).trim().toLowerCase() !== detailsNorm
      ? String(act.state).trim()
      : "";

    const candidates = [act.largeImage, act.iconOverrideUrl, act.iconFallbackUrl].filter(
      (u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx
    );
    const primarySrc = candidates[0] || null;
    const secondarySrc = candidates[1] || null;
    const tertiarySrc = candidates[2] || null;
    const fallbackBoxClass = "w-14 h-14 rounded-xl border border-purple-200/70 dark:border-violet-500/30 bg-[#5865F2]/10 dark:bg-[#1a1236] flex items-center justify-center";
    const smallBadgeHtml = act.smallImage
      ? `<img src="${esc(act.smallImage)}" alt="" title="${esc(act.smallText || "")}" class="w-5 h-5 rounded-full object-cover absolute -bottom-1 -right-1 ring-2 ring-white dark:ring-[#150e2b] bg-[#110b24]" onerror="this.style.display='none'">`
      : "";

    const imgHtml = primarySrc
      ? `
        <div class="relative w-14 h-14 shrink-0">
          <img src="${esc(primarySrc)}"
               ${secondarySrc ? `data-fallback-src="${esc(secondarySrc)}"` : ""}
               ${tertiarySrc ? `data-fallback-src2="${esc(tertiarySrc)}"` : ""}
               alt=""
               title="${esc(act.largeText || act.name)}"
               class="w-14 h-14 rounded-xl object-cover border border-purple-200/60 dark:border-violet-500/30 bg-[#110b24]"
               onerror="window.__discordIconErr(this)">
          <div class="hidden ${fallbackBoxClass}">${getActivityFallbackSvg(act.type)}</div>
          ${smallBadgeHtml}
        </div>`
      : `
        <div class="relative w-14 h-14 shrink-0">
          <div class="${fallbackBoxClass}">${getActivityFallbackSvg(act.type)}</div>
          ${smallBadgeHtml}
        </div>`;

    let timingHtml = "";
    if (hasRange) {
      timingHtml = `
        <div class="pt-2 space-y-1">
          <div class="h-1.5 w-full rounded-full bg-purple-200/80 dark:bg-white/10 overflow-hidden">
            <div data-dprog-start="${act.start}" data-dprog-end="${act.end}" class="h-full rounded-full ${act.accent} transition-all duration-1000 linear" style="width:${pct.toFixed(1)}%"></div>
          </div>
          <div class="flex items-center justify-between font-mono text-[10px] text-slate-500 dark:text-slate-400">
            <span data-dtime-start="${act.start}" data-dtime-end="${act.end}" data-dtime-mode="elapsed-pair">${formatClock(Math.min(now - act.start, act.end - act.start))}</span>
            <span data-dtime-end="${act.end}" data-dtime-mode="long-left" class="font-bold ${act.labelColor}">${formatRemainingLong(act.end - now)}</span>
            <span>${formatClock(act.end - act.start)}</span>
          </div>
        </div>`;
    } else if (act.start) {
      timingHtml = `
        <div class="pt-1 font-mono text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-1.5">
          <span>●</span>
          <span data-dtime-start="${act.start}" data-dtime-mode="elapsed-text">${formatClock(now - act.start)} elapsed</span>
        </div>`;
    } else if (act.end && act.end > now) {
      timingHtml = `
        <div class="pt-1 font-mono text-[10px] font-bold ${act.labelColor}">
          <span data-dtime-end="${act.end}" data-dtime-mode="long-left">${formatRemainingLong(act.end - now)}</span>
        </div>`;
    }

    const titleHtml = act.trackUrl
      ? `<a href="${esc(act.trackUrl)}" target="_blank" rel="noopener noreferrer" class="font-bold text-slate-900 dark:text-white hover:underline truncate block">${esc(act.name)}</a>`
      : `<div class="font-bold text-slate-900 dark:text-white truncate">${esc(act.name)}</div>`;

    return `
      <div class="rounded-xl border border-purple-200/70 dark:border-violet-500/20 bg-purple-50/75 dark:bg-[#0e091d]/90 p-3 space-y-1.5">
        <div class="flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider font-bold ${act.labelColor}">
          <span>${esc(act.verb)}${act.isSpotify ? " Spotify" : ""}</span>
          ${act.end && act.end > now ? `<span data-dtime-end="${act.end}" data-dtime-mode="compact-left" class="opacity-90">${formatRemainingShort(act.end - now)}</span>` : ""}
        </div>
        <div class="flex items-center gap-3">
          ${imgHtml}
          <div class="min-w-0 flex-1 text-xs leading-snug">
            ${titleHtml}
            ${detailsText ? `<div class="text-slate-600 dark:text-slate-300 truncate">${esc(detailsText)}</div>` : ""}
            ${stateText ? `<div class="text-slate-500 dark:text-slate-400 truncate">${esc(stateText)}</div>` : ""}
          </div>
        </div>
        ${timingHtml}
      </div>`;
  }

  function setDiscordExtrasOpen(open) {
    const card = document.getElementById("discord-presence-card");
    const drawer = document.getElementById("discord-extras-drawer");
    const toggle = document.getElementById("discord-extras-toggle");
    if (drawer) {
      drawer.classList.toggle("opacity-100", open);
      drawer.classList.toggle("visible", open);
      drawer.classList.toggle("pointer-events-auto", open);
      drawer.classList.toggle("translate-y-0", open);
      drawer.classList.toggle("opacity-0", !open);
      drawer.classList.toggle("invisible", !open);
      drawer.classList.toggle("pointer-events-none", !open);
      drawer.classList.toggle("-translate-y-1", !open);
    }
    if (card && drawer) {
      card.classList.toggle("rounded-b-none", open);
      card.classList.toggle("border-b-purple-200/40", open);
      card.classList.toggle("dark:border-b-violet-500/20", open);
    }
    if (toggle) {
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      const chev = toggle.querySelector("[data-chev]");
      if (chev) chev.textContent = open ? "▲" : "▾";
    }
  }

  function renderDiscordPresence() {
    const root = document.getElementById("discord-activity-root");
    if (!root) return;

    const hd = readHubData();
    const profileUrl = toHttps(hd?.profile?.discord) || `https://discord.com/users/${activeDiscordId}/`;

    if (lanyardNotMonitored) {
      discordHasExtras = false;
      discordCardPinned = false;
      discordHovering = false;
      root.innerHTML = `
        <a href="https://discord.com/invite/lanyard" target="_blank" rel="noopener noreferrer"
           class="flex items-center gap-2.5 w-full max-w-md px-4 py-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/15 font-mono text-xs text-amber-700 dark:text-amber-300 transition-colors">
          <span class="h-2.5 w-2.5 rounded-full bg-amber-400 shrink-0"></span>
          <span>Join discord.gg/lanyard to activate live Discord status ↗</span>
        </a>`;
      return;
    }

    if (!latestPresence) {
      discordHasExtras = false;
      root.innerHTML = `
        <div class="w-full max-w-md rounded-2xl border border-purple-200/80 dark:border-violet-500/25 bg-white/80 dark:bg-[#150e2b]/85 backdrop-blur-xl shadow-lg shadow-purple-950/15 p-4 space-y-3">
          <div class="flex items-center gap-3">
            <div class="w-11 h-11 rounded-full bg-purple-200/70 dark:bg-violet-500/20 animate-pulse shrink-0"></div>
            <div class="space-y-1.5 flex-1 min-w-0">
              <div class="h-3.5 w-24 rounded bg-purple-200/70 dark:bg-violet-500/20 animate-pulse"></div>
              <div class="h-2.5 w-36 rounded bg-purple-200/60 dark:bg-violet-500/15 animate-pulse"></div>
            </div>
          </div>
          <div class="rounded-xl border border-dashed border-purple-200/80 dark:border-violet-500/20 bg-purple-50/50 dark:bg-[#0e091d]/60 px-3.5 py-3 flex items-center gap-2.5 font-mono text-[11px] text-slate-500 dark:text-violet-300/75">
            <span class="h-2 w-2 rounded-full bg-slate-400 animate-pulse shrink-0"></span>
            <span>CONNECTING TO DISCORD PRESENCE...</span>
          </div>
        </div>`;
      return;
    }

    const statusKey = latestPresence.discord_status || "offline";
    const meta = STATUS_META[statusKey] || STATUS_META.offline;
    const user = latestPresence.discord_user || {};
    const displayName = user.global_name || user.username || "SpEsHuL07";
    const handle = user.username ? `@${user.username}` : "";
    const avatarUrl = getDiscordAvatarUrl(user);
    const { customStatus, items } = extractActivitiesList(latestPresence);
    const primary = items[0] || null;
    const extras = items.slice(1);
    const now = Date.now();

    discordHasExtras = extras.length > 0;
    if (!discordHasExtras) {
      discordCardPinned = false;
      discordHovering = false;
    }
    const drawerOpen = discordHasExtras && (discordCardPinned || discordHovering);

    const avatarFallbackDiv = `<div class="${avatarUrl ? "hidden " : ""}w-11 h-11 rounded-full bg-[#5865F2] ring-2 ${meta.ring} flex items-center justify-center">${DISCORD_MARK_SVG}</div>`;
    const avatarHtml = avatarUrl
      ? `<img src="${esc(avatarUrl)}" alt="${esc(displayName)}" class="w-11 h-11 rounded-full object-cover ring-2 ${meta.ring}" onerror="this.classList.add('hidden');this.nextElementSibling.classList.remove('hidden');">${avatarFallbackDiv}`
      : avatarFallbackDiv;

    const primaryHtml = primary
      ? renderActivityCard(primary, now)
      : `
        <div class="rounded-xl border border-dashed border-purple-200/80 dark:border-violet-500/20 bg-purple-50/50 dark:bg-[#0e091d]/60 px-3.5 py-3 font-mono text-[11px] text-slate-500 dark:text-slate-400">
          ${statusKey === "offline" ? "Currently offline on Discord." : "Nothing active right now — just chilling online."}
        </div>`;

    const wsOpen = lanyardWs && lanyardWs.readyState === 1;
    const footerRightHtml = discordHasExtras
      ? `
        <button type="button" id="discord-extras-toggle" aria-expanded="${drawerOpen ? "true" : "false"}"
                class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-violet-500/35 bg-violet-500/10 hover:bg-violet-500/20 text-violet-700 dark:text-violet-300 font-bold transition-colors">
          <span>+${extras.length} more</span>
          <span data-chev>${drawerOpen ? "▲" : "▾"}</span>
        </button>`
      : `<span>${items.length === 1 ? "1 active" : "Discord"}</span>`;

    const extrasDrawerHtml = discordHasExtras
      ? `
        <div id="discord-extras-drawer"
             class="absolute left-0 right-0 top-full -mt-px z-50 rounded-b-2xl border border-t-0 border-purple-300/80 dark:border-violet-500/35 bg-white/95 dark:bg-[#150e2b]/95 backdrop-blur-xl shadow-2xl shadow-purple-950/40 px-4 pb-4 pt-2.5 space-y-2 transition-all duration-200 ${drawerOpen ? "opacity-100 visible pointer-events-auto translate-y-0" : "opacity-0 invisible pointer-events-none -translate-y-1"}">
          <div class="border-t border-purple-200/60 dark:border-violet-500/15 pt-2.5 flex items-center justify-between font-mono text-[9px] uppercase tracking-wider text-slate-400">
            <span>Also active</span>
            <span>${extras.length} more</span>
          </div>
          <div class="max-h-[320px] overflow-y-auto space-y-2 pr-0.5">
            ${extras.map((act) => renderActivityCard(act, now)).join("")}
          </div>
        </div>`
      : "";

    root.innerHTML = `
      <div id="discord-presence-wrap" class="relative w-full max-w-md">
        <div id="discord-presence-card"
             class="rounded-2xl ${drawerOpen ? "rounded-b-none border-b-purple-200/40 dark:border-b-violet-500/20" : ""} border border-purple-200/85 dark:border-violet-500/30 ${meta.hoverBorder} bg-white/85 dark:bg-[#150e2b]/90 backdrop-blur-xl shadow-lg shadow-purple-950/20 p-4 space-y-3 transition-all duration-200">
          <!-- Profile Header -->
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              <div class="relative shrink-0">
                ${avatarHtml}
                <span class="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full ${meta.dot} ring-2 ring-white dark:ring-[#150e2b]"></span>
              </div>
              <div class="min-w-0">
                <div class="font-bold text-sm text-slate-900 dark:text-white truncate">${esc(displayName)}</div>
                <div class="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">${esc(handle)}${handle ? " · " : ""}<span class="${meta.text} font-semibold">${esc(meta.label)}</span></div>
              </div>
            </div>
            <a href="${esc(profileUrl)}" target="_blank" rel="noopener noreferrer"
               class="font-mono text-[10px] font-bold px-2.5 py-1 rounded-lg bg-[#5865F2]/15 border border-[#5865F2]/35 text-[#5865F2] dark:text-indigo-300 hover:bg-[#5865F2]/25 shrink-0 transition-colors">
              PROFILE ↗
            </a>
          </div>

          ${customStatus ? `<div class="rounded-lg bg-purple-50 dark:bg-[#0e091d] border border-purple-200/70 dark:border-violet-500/20 px-3 py-1.5 font-mono text-[11px] text-slate-700 dark:text-violet-200">“${esc(customStatus)}”</div>` : ""}

          <!-- Primary Live Activity -->
          ${primaryHtml}

          <!-- Footer -->
          <div class="flex items-center justify-between gap-2 pt-1 border-t border-purple-200/60 dark:border-violet-500/15 font-mono text-[9px] text-slate-400 uppercase tracking-wider">
            <span class="inline-flex items-center gap-1.5">
              <span class="w-1.5 h-1.5 rounded-full ${wsOpen ? "bg-emerald-400" : "bg-amber-400"}"></span>
              ${wsOpen ? "Live via Lanyard WS" : "Synced via Lanyard REST"}
            </span>
            ${footerRightHtml}
          </div>
        </div>

        ${extrasDrawerHtml}
      </div>
    `;

    // Bind hover + tap/pin only when extra activities exist
    const wrap = document.getElementById("discord-presence-wrap");
    const toggle = document.getElementById("discord-extras-toggle");
    if (wrap && discordHasExtras) {
      const showExtras = () => {
        if (discordHoverTimer) { clearTimeout(discordHoverTimer); discordHoverTimer = null; }
        discordHovering = true;
        setDiscordExtrasOpen(true);
      };
      const hideExtras = () => {
        if (discordCardPinned) return;
        discordHoverTimer = setTimeout(() => {
          discordHovering = false;
          setDiscordExtrasOpen(false);
        }, 140);
      };
      wrap.addEventListener("mouseenter", showExtras);
      wrap.addEventListener("mouseleave", hideExtras);
      if (toggle) {
        toggle.addEventListener("click", (e) => {
          e.stopPropagation();
          discordCardPinned = !discordCardPinned;
          if (discordCardPinned) {
            showExtras();
          } else {
            if (discordHoverTimer) { clearTimeout(discordHoverTimer); discordHoverTimer = null; }
            discordHovering = false;
            setDiscordExtrasOpen(false);
          }
        });
      }
    }
  }

  function tickDiscordTimers() {
    const now = Date.now();
    document.querySelectorAll("[data-dprog-start][data-dprog-end]").forEach((bar) => {
      const s = Number(bar.getAttribute("data-dprog-start"));
      const e = Number(bar.getAttribute("data-dprog-end"));
      if (e > s) {
        const pct = Math.max(0, Math.min(100, ((now - s) / (e - s)) * 100));
        bar.style.width = `${pct.toFixed(1)}%`;
      }
    });
    document.querySelectorAll("[data-dtime-mode]").forEach((el) => {
      const mode = el.getAttribute("data-dtime-mode");
      const s = Number(el.getAttribute("data-dtime-start") || 0);
      const e = Number(el.getAttribute("data-dtime-end") || 0);
      if (mode === "compact-left" && e) {
        el.textContent = e > now ? formatRemainingShort(e - now) : "ending...";
      } else if (mode === "long-left" && e) {
        el.textContent = e > now ? formatRemainingLong(e - now) : "0s left";
      } else if (mode === "compact-elapsed" && s) {
        el.textContent = formatClock(now - s);
      } else if (mode === "elapsed-text" && s) {
        el.textContent = `${formatClock(now - s)} elapsed`;
      } else if (mode === "elapsed-pair" && s && e) {
        el.textContent = formatClock(Math.min(now - s, e - s));
      }
    });
  }

  async function fetchLanyardRest() {
    try {
      const res = await fetch(`${LANYARD_REST_BASE}${encodeURIComponent(activeDiscordId)}`, {
        headers: { Accept: "application/json" },
      });
      if (res.status === 404) {
        lanyardNotMonitored = true;
        closeLanyardWs();
        renderDiscordPresence();
        return;
      }
      if (!res.ok) return;
      const json = await res.json();
      if (json && json.success && json.data) {
        lanyardNotMonitored = false;
        latestPresence = json.data;
        renderDiscordPresence();
      }
    } catch (_) {}
  }

  function closeLanyardWs() {
    if (lanyardHeartbeat) { clearInterval(lanyardHeartbeat); lanyardHeartbeat = null; }
    if (lanyardReconnectTimer) { clearTimeout(lanyardReconnectTimer); lanyardReconnectTimer = null; }
    if (lanyardWs) {
      try { lanyardWs.onclose = null; lanyardWs.close(); } catch (_) {}
      lanyardWs = null;
    }
  }

  function connectLanyardWs() {
    if (lanyardDestroyed || lanyardNotMonitored) return;
    closeLanyardWs();
    try {
      const ws = new WebSocket(LANYARD_WS_URL);
      lanyardWs = ws;

      ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch (_) { return; }
        if (msg.op === 1) {
          lanyardReconnectDelay = 2000;
          const interval = Number(msg.d?.heartbeat_interval) || 30000;
          ws.send(JSON.stringify({ op: 2, d: { subscribe_to_id: activeDiscordId } }));
          if (lanyardHeartbeat) clearInterval(lanyardHeartbeat);
          lanyardHeartbeat = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ op: 3 }));
            }
          }, interval);
        } else if (msg.op === 0 && (msg.t === "INIT_STATE" || msg.t === "PRESENCE_UPDATE")) {
          if (msg.d && typeof msg.d === "object") {
            const payload = msg.d.discord_user ? msg.d : msg.d[activeDiscordId] || null;
            if (payload) {
              lanyardNotMonitored = false;
              latestPresence = payload;
              renderDiscordPresence();
            }
          }
        }
      };

      ws.onerror = () => {};
      ws.onclose = () => {
        if (lanyardHeartbeat) { clearInterval(lanyardHeartbeat); lanyardHeartbeat = null; }
        if (!lanyardDestroyed && !lanyardNotMonitored) {
          lanyardReconnectTimer = setTimeout(connectLanyardWs, lanyardReconnectDelay);
          lanyardReconnectDelay = Math.min(30000, Math.round(lanyardReconnectDelay * 1.6));
        }
      };
    } catch (_) {}
  }

  window.syncDiscordPresenceId = (discordUrl) => {
    const parsed = parseDiscordUserId(discordUrl);
    if (parsed !== activeDiscordId) {
      activeDiscordId = parsed;
      latestPresence = null;
      lanyardNotMonitored = false;
      fetchLanyardRest();
      connectLanyardWs();
    }
  };

  document.addEventListener("pointermove", (e) => {
    if (!discordHasExtras || !discordHovering || discordCardPinned) return;
    const wrap = document.getElementById("discord-presence-wrap");
    if (!wrap || !wrap.contains(e.target)) {
      if (discordHoverTimer) { clearTimeout(discordHoverTimer); discordHoverTimer = null; }
      discordHovering = false;
      setDiscordExtrasOpen(false);
    }
  });
  document.addEventListener("click", (e) => {
    if (!discordCardPinned) return;
    const wrap = document.getElementById("discord-presence-wrap");
    if (wrap && !wrap.contains(e.target)) {
      if (discordHoverTimer) { clearTimeout(discordHoverTimer); discordHoverTimer = null; }
      discordCardPinned = false;
      discordHovering = false;
      setDiscordExtrasOpen(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (discordCardPinned || discordHovering)) {
      if (discordHoverTimer) { clearTimeout(discordHoverTimer); discordHoverTimer = null; }
      discordCardPinned = false;
      discordHovering = false;
      setDiscordExtrasOpen(false);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. TVMAZE API HELPERS
  // ---------------------------------------------------------------------------
  function mapTvMazeShow(show, status = "watched", fallbackQuery = "") {
    const premiered = show.premiered || null;
    const year = premiered ? Number(premiered.slice(0, 4)) || null : null;
    const networkName = show.network?.name || show.webChannel?.name || null;
    const countryCode = show.network?.country?.code || show.webChannel?.country?.code || null;
    return {
      tvmazeId: show.id ?? null,
      imdbId: show.externals?.imdb || null,
      title: show.name || fallbackQuery || "Unknown Show",
      query: fallbackQuery || show.name || "",
      preferredYear: year,
      preferredCountry: countryCode,
      status: status === "watching" ? "watching" : "watched",
      poster: toHttps(show.image?.medium || show.image?.original || null),
      posterHiRes: toHttps(show.image?.original || show.image?.medium || null),
      year,
      premiered,
      ended: show.ended || null,
      rating: typeof show.rating?.average === "number" ? show.rating.average : null,
      genres: Array.isArray(show.genres) ? show.genres.slice(0, 4) : [],
      showStatus: show.status || null,
      network: networkName,
      tvmazeUrl: toHttps(show.url || null),
      summary: stripHtml(show.summary || ""),
    };
  }

  async function tvMazeFetchJson(url) {
    let res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.status === 429) {
      await sleep(10500);
      res = await fetch(url, { headers: { Accept: "application/json" } });
    }
    return res;
  }

  function pickBestTvMazeResult(results, queryTitle, preferredYear = null, preferredCountry = null) {
    if (!Array.isArray(results) || !results.length) return null;
    const target = String(queryTitle || "").trim().toLowerCase();
    const scored = results.map((item, idx) => {
      const s = item?.show || item;
      const name = String(s?.name || "").trim().toLowerCase();
      const pYear = s?.premiered ? Number(s.premiered.slice(0, 4)) : null;
      const country = s?.network?.country?.code || s?.webChannel?.country?.code || null;
      let pts = (item?.score || 0) * 10;
      if (name === target) pts += 40;
      if (preferredYear && pYear === Number(preferredYear)) pts += 60;
      if (preferredCountry && country === preferredCountry) pts += 25;
      if (s?.image?.medium || s?.image?.original) pts += 5;
      // Tie-break slightly by original TVmaze ranking
      pts -= idx * 0.5;
      return { show: s, pts };
    });
    scored.sort((a, b) => b.pts - a.pts);
    return scored[0]?.show || null;
  }

  async function lookupTvMazeShow(rawQuery, preferredYear = null, preferredCountry = null) {
    const q = String(rawQuery || "").trim();
    if (!q) throw new Error("Enter a show title or IMDb ID.");

    // IMDb ID lookup (tt0903747 or imdb:tt0903747)
    const imdbMatch = q.match(/^(?:imdb:)?(tt\d{6,10})$/i);
    if (imdbMatch) {
      const res = await tvMazeFetchJson(`${TVMAZE_BASE}/lookup/shows?imdb=${encodeURIComponent(imdbMatch[1].toLowerCase())}`);
      if (res.status === 404) throw new Error(`No TVmaze match found for IMDb ID ${imdbMatch[1]}.`);
      if (!res.ok) throw new Error(`TVmaze HTTP ${res.status}`);
      return await res.json();
    }

    // Check if the user appended a year e.g. "The Office (2005)" or "Dexter 2006"
    let cleanTitle = q;
    let yearHint = preferredYear;
    const yrParen = q.match(/^(.*?)\s*\((\d{4})\)\s*$/);
    const yrTail = !yrParen && q.match(/^(.*?)\s+((?:19|20)\d{2})$/);
    if (yrParen) {
      cleanTitle = yrParen[1].trim();
      yearHint = Number(yrParen[2]);
    } else if (yrTail && yrTail[1].trim().length >= 2) {
      cleanTitle = yrTail[1].trim();
      yearHint = Number(yrTail[2]);
    }

    if (yearHint || preferredCountry) {
      const res = await tvMazeFetchJson(`${TVMAZE_BASE}/search/shows?q=${encodeURIComponent(cleanTitle)}`);
      if (!res.ok) throw new Error(`TVmaze HTTP ${res.status}`);
      const results = await res.json();
      const picked = pickBestTvMazeResult(results, cleanTitle, yearHint, preferredCountry);
      if (picked) return picked;
    }

    const res = await tvMazeFetchJson(`${TVMAZE_BASE}/singlesearch/shows?q=${encodeURIComponent(cleanTitle)}`);
    if (res.status === 404) throw new Error(`No TVmaze match found for "${cleanTitle}".`);
    if (!res.ok) throw new Error(`TVmaze HTTP ${res.status}`);
    return await res.json();
  }

  function makeFallbackPosterHtml(show, sizeClass = "text-xs") {
    const yr = show.year || show.preferredYear || "";
    return `
      <div class="w-full h-full bg-gradient-to-br from-[#2a1a52] via-[#191132] to-[#110b24] p-3 flex flex-col justify-between">
        <span class="font-mono text-[9px] uppercase tracking-widest text-fuchsia-300/70">TV Series</span>
        <div class="space-y-1">
          <div class="font-extrabold text-white leading-tight ${sizeClass}">${esc(show.title)}</div>
          ${yr ? `<div class="font-mono text-[10px] text-violet-300/80">${esc(yr)}</div>` : ""}
        </div>
      </div>`;
  }

  function setSingleWatching(shows, targetIndex) {
    shows.forEach((s, i) => {
      s.status = i === targetIndex ? "watching" : "watched";
    });
  }

  // ---------------------------------------------------------------------------
  // 3. PORTAL "NOW WATCHING" SLOT & SERIES VAULT VIEW
  // ---------------------------------------------------------------------------
  window.renderPortalWatching = () => {
    const slot = document.getElementById("portal-watching-slot");
    if (!slot) return;
    const shows = getShowsList();
    const watching = shows.find((s) => s && s.status === "watching") || null;

    if (!watching) {
      slot.innerHTML = `
        <div class="flex items-center justify-between gap-3">
          <span class="font-mono text-xs text-slate-500 dark:text-violet-300/65">NOW WATCHING</span>
          <button type="button" onclick="openSeries()" class="font-mono text-xs text-fuchsia-500 hover:underline font-semibold">
            Nothing pinned · Series →
          </button>
        </div>`;
      return;
    }

    const poster = watching.posterHiRes || watching.poster;
    const yearTxt = watching.year || watching.preferredYear || "";
    const metaParts = [yearTxt, watching.rating ? `★ ${watching.rating.toFixed(1)}` : ""].filter(Boolean).join(" • ");
    const genresTxt = Array.isArray(watching.genres) && watching.genres.length ? watching.genres.slice(0, 2).join(" · ") : (watching.network || "");

    const posterHtml = poster
      ? `<img src="${esc(poster)}" alt="${esc(watching.title)}" loading="lazy" class="w-full h-full object-cover" onerror="this.onerror=null;this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden')"><div class="hidden w-full h-full">${makeFallbackPosterHtml(watching, "text-[11px]")}</div>`
      : makeFallbackPosterHtml(watching, "text-[11px]");

    slot.innerHTML = `
      <div onclick="openSeries()" role="button" tabindex="0" onkeydown="if(event.key==='Enter')openSeries()"
           class="group flex items-stretch gap-3.5 rounded-xl p-2 -mx-2 hover:bg-purple-100/50 dark:hover:bg-violet-500/10 transition-colors cursor-pointer">
        <div class="w-[88px] sm:w-[94px] aspect-[2/3] rounded-xl overflow-hidden shrink-0 border border-purple-200/80 dark:border-violet-500/30 shadow-md bg-[#110b24] transition-transform duration-300 group-hover:scale-[1.03]">
          ${posterHtml}
        </div>
        <div class="min-w-0 flex-1 flex flex-col justify-between py-0.5">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-fuchsia-500/15 border border-fuchsia-500/35 text-fuchsia-600 dark:text-fuchsia-300">
                <span class="w-1.5 h-1.5 rounded-full bg-fuchsia-400 animate-pulse"></span>Now Watching
              </span>
            </div>
            <div class="font-extrabold text-base sm:text-lg text-slate-900 dark:text-white leading-tight line-clamp-2 group-hover:text-fuchsia-500 dark:group-hover:text-fuchsia-300 transition-colors">
              ${esc(watching.title)}
            </div>
            ${metaParts ? `<div class="font-mono text-xs text-slate-500 dark:text-violet-300/80 font-semibold">${esc(metaParts)}</div>` : ""}
            ${genresTxt ? `<div class="font-mono text-[10px] text-slate-400 truncate">${esc(genresTxt)}</div>` : ""}
          </div>
          <div class="flex items-center justify-between gap-2 pt-2 font-mono text-[10px]">
            <span class="text-slate-400">${poster ? "via TVmaze" : "Cover pending"}</span>
            <span class="font-bold text-fuchsia-500 dark:text-fuchsia-300 group-hover:translate-x-0.5 transition-transform">SERIES VAULT →</span>
          </div>
        </div>
      </div>`;
  };

  window.renderSeriesView = () => {
    const hero = document.getElementById("series-watching-hero");
    const grid = document.getElementById("series-watched-grid");
    const badge = document.getElementById("series-count-badge");
    const wCount = document.getElementById("series-watched-count");
    const noRes = document.getElementById("series-no-results");
    if (!grid) return;

    const shows = getShowsList();
    const watching = shows.find((s) => s && s.status === "watching") || null;
    const watchedAll = shows.filter((s) => s && s.status !== "watching");

    if (badge) badge.textContent = `${shows.length} ${shows.length === 1 ? "SHOW" : "SHOWS"}`;

    if (hero) {
      if (!watching) {
        hero.innerHTML = "";
      } else {
        const poster = watching.posterHiRes || watching.poster;
        const yearTxt = watching.year || watching.preferredYear || "";
        const rangeTxt = yearTxt && watching.ended ? `${yearTxt}–${String(watching.ended).slice(0, 4)}` : yearTxt ? `${yearTxt}` : "";
        const genresHtml = (watching.genres || []).map((g) => `<span class="px-2 py-0.5 rounded-md bg-purple-100/80 dark:bg-violet-500/15 border border-purple-200 dark:border-violet-500/25 font-mono text-[10px] text-violet-700 dark:text-violet-200">${esc(g)}</span>`).join("");
        const posterHtml = poster
          ? `<img src="${esc(poster)}" alt="${esc(watching.title)}" class="w-full h-full object-cover" onerror="this.onerror=null;this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden')"><div class="hidden w-full h-full">${makeFallbackPosterHtml(watching, "text-base")}</div>`
          : makeFallbackPosterHtml(watching, "text-base");

        hero.innerHTML = `
          <div class="rounded-2xl border border-fuchsia-500/35 bg-gradient-to-br from-white/90 via-purple-50/80 to-fuchsia-50/70 dark:from-[#1b1236]/90 dark:via-[#191132]/90 dark:to-[#241138]/85 p-5 sm:p-6 shadow-md shadow-purple-950/15">
            <div class="flex flex-col sm:flex-row gap-5 sm:gap-6 items-start">
              <div class="w-32 sm:w-40 aspect-[2/3] rounded-xl overflow-hidden shrink-0 border border-fuchsia-500/35 shadow-xl bg-[#110b24]">
                ${posterHtml}
              </div>
              <div class="min-w-0 flex-1 space-y-3">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-widest px-2.5 py-1 rounded-md bg-fuchsia-500/15 border border-fuchsia-500/40 text-fuchsia-600 dark:text-fuchsia-300">
                    <span class="w-1.5 h-1.5 rounded-full bg-fuchsia-400 animate-pulse"></span>Currently Watching
                  </span>
                  ${rangeTxt ? `<span class="font-mono text-xs font-bold text-slate-500 dark:text-violet-300/80">${esc(rangeTxt)}</span>` : ""}
                  ${watching.rating ? `<span class="font-mono text-xs font-bold px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-500">★ ${watching.rating.toFixed(1)}</span>` : ""}
                  ${watching.network ? `<span class="font-mono text-[11px] text-slate-400">${esc(watching.network)}</span>` : ""}
                </div>
                <h3 class="text-2xl sm:text-4xl font-black tracking-tight text-slate-900 dark:text-white leading-tight">${esc(watching.title)}</h3>
                ${genresHtml ? `<div class="flex flex-wrap gap-1.5">${genresHtml}</div>` : ""}
                ${watching.summary ? `<p class="text-sm text-slate-600 dark:text-slate-300/90 leading-relaxed max-w-3xl">${esc(watching.summary)}</p>` : ""}
                <div class="flex flex-wrap items-center gap-2.5 pt-1 font-mono text-xs">
                  ${watching.tvmazeUrl ? `<a href="${esc(watching.tvmazeUrl)}" target="_blank" rel="noopener noreferrer" class="px-3.5 py-2 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white font-bold transition-colors">TVmaze Page ↗</a>` : ""}
                  ${!poster ? `<button type="button" onclick="openAdminModal(); switchAdminTab('series');" class="px-3.5 py-2 rounded-lg border border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-300 font-bold hover:bg-fuchsia-500/25">Fetch Cover Art in Admin →</button>` : ""}
                </div>
              </div>
            </div>
          </div>`;
      }
    }

    const q = (document.getElementById("series-search")?.value || "").trim().toLowerCase();
    const sortBy = document.getElementById("series-sort")?.value || "default";

    let list = watchedAll.filter((s) => {
      if (!q) return true;
      const inTitle = String(s.title || "").toLowerCase().includes(q);
      const inGenre = Array.isArray(s.genres) && s.genres.some((g) => String(g).toLowerCase().includes(q));
      return inTitle || inGenre;
    });

    if (sortBy === "title") {
      list = [...list].sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
    } else if (sortBy === "rating") {
      list = [...list].sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
    } else if (sortBy === "year") {
      list = [...list].sort((a, b) => ((b.year || b.preferredYear || 0) - (a.year || a.preferredYear || 0)));
    }

    if (wCount) wCount.textContent = `${list.length} ${list.length === 1 ? "show" : "shows"}`;

    if (!list.length) {
      grid.innerHTML = "";
      if (noRes) noRes.classList.remove("hidden");
      return;
    }
    if (noRes) noRes.classList.add("hidden");

    grid.innerHTML = list.map((s) => {
      const poster = s.posterHiRes || s.poster;
      const yr = s.year || s.preferredYear || "";
      const tag = s.tvmazeUrl ? "a" : "div";
      const attrs = s.tvmazeUrl ? `href="${esc(s.tvmazeUrl)}" target="_blank" rel="noopener noreferrer"` : "";
      const imgHtml = poster
        ? `<img src="${esc(poster)}" alt="${esc(s.title)}" loading="lazy" class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105" onerror="this.onerror=null;this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden');const ov=this.parentElement.querySelector('[data-poster-overlay]');if(ov)ov.classList.add('hidden');const nc=this.parentElement.querySelector('[data-no-cover-badge]');if(nc)nc.classList.remove('hidden');"><div class="hidden relative z-10 w-full h-full">${makeFallbackPosterHtml(s, "text-sm")}</div>`
        : makeFallbackPosterHtml(s, "text-sm");

      return `
        <${tag} ${attrs} class="group relative aspect-[2/3] w-full rounded-xl overflow-hidden border border-purple-200/80 dark:border-violet-500/25 bg-[#191132] shadow-sm shadow-purple-950/15 hover:border-fuchsia-400/70 hover:-translate-y-1 hover:shadow-xl hover:shadow-purple-950/35 transition-all duration-300 block">
          ${imgHtml}
          ${s.rating ? `<div class="absolute top-2 right-2 z-20 font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-black/75 backdrop-blur-sm text-amber-400 border border-amber-400/30">★ ${s.rating.toFixed(1)}</div>` : ""}
          ${poster ? `
          <div data-no-cover-badge="true" class="hidden absolute top-2 left-2 z-20 font-mono text-[9px] font-bold px-1.5 py-0.5 rounded bg-fuchsia-500/25 border border-fuchsia-400/40 text-fuchsia-200 uppercase">No Cover</div>
          <div data-poster-overlay="true" class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent pt-10 pb-2.5 px-2.5">
            <div class="font-bold text-xs sm:text-sm text-white leading-tight line-clamp-2">${esc(s.title)}</div>
            ${yr ? `<div class="font-mono text-[10px] text-violet-200/85 mt-0.5">${esc(yr)}</div>` : ""}
          </div>` : `<div class="absolute top-2 left-2 font-mono text-[9px] font-bold px-1.5 py-0.5 rounded bg-fuchsia-500/25 border border-fuchsia-400/40 text-fuchsia-200 uppercase">No Cover</div>`}
        </${tag}>`;
    }).join("");
  };

  // ---------------------------------------------------------------------------
  // 4. ADMIN -> 6. TV SERIES MANAGER
  // ---------------------------------------------------------------------------
  let isBulkFetching = false;

  function setSeriesProgress(msg, isError = false) {
    const el = document.getElementById("adm-series-progress");
    if (!el) return;
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.classList.remove("hidden");
    el.className = isError
      ? "rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-500 dark:text-rose-300"
      : "rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px] text-violet-700 dark:text-violet-200";
    el.textContent = msg;
  }

  function refreshAllSeriesUI() {
    renderAdminSeriesList();
    window.renderPortalWatching();
    window.renderSeriesView();
  }

  function renderAdminSeriesList() {
    const container = document.getElementById("adm-series-list");
    const summaryEl = document.getElementById("adm-series-summary");
    const missingBtn = document.getElementById("adm-series-fetch-missing-btn");
    if (!container) return;

    const shows = getShowsList();
    const missingCount = shows.filter((s) => !s.poster && !s.posterHiRes).length;

    if (summaryEl) {
      summaryEl.textContent = `${shows.length} ${shows.length === 1 ? "show" : "shows"} • ${missingCount > 0 ? `${missingCount} missing cover art` : "all covers synced"}`;
    }
    const addBtn = document.getElementById("adm-series-add-btn");
    const queryInput = document.getElementById("adm-new-series-query");
    const statusSel = document.getElementById("adm-new-series-status");
    if (addBtn) addBtn.disabled = isBulkFetching;
    if (queryInput) queryInput.disabled = isBulkFetching;
    if (statusSel) statusSel.disabled = isBulkFetching;

    if (missingBtn) {
      if (missingCount > 0) {
        missingBtn.disabled = isBulkFetching;
        missingBtn.textContent = isBulkFetching ? "Fetching..." : `⚡ Fetch Missing Covers (${missingCount})`;
        missingBtn.classList.remove("hidden");
      } else {
        missingBtn.classList.add("hidden");
      }
    }

    if (!shows.length) {
      container.innerHTML = `<div class="p-4 text-center text-slate-400">No TV series yet. Add one above!</div>`;
      return;
    }

    container.innerHTML = shows.map((s, idx) => {
      const isWatching = s.status === "watching";
      const thumbHtml = s.poster
        ? `<img src="${esc(s.poster)}" alt="" class="w-8 aspect-[2/3] rounded object-cover shrink-0 bg-[#110b24] border border-purple-200/60 dark:border-violet-500/25" onerror="this.onerror=null;this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden')"><div class="hidden w-8 aspect-[2/3] rounded shrink-0 bg-purple-100 dark:bg-[#110b24] border border-dashed border-purple-300 dark:border-violet-500/30 flex items-center justify-center text-[9px] text-slate-400">?</div>`
        : `<div class="w-8 aspect-[2/3] rounded shrink-0 bg-purple-100 dark:bg-[#110b24] border border-dashed border-purple-300 dark:border-violet-500/30 flex items-center justify-center text-[9px] text-slate-400">?</div>`;
      const yr = s.year || s.preferredYear || "";
      const ratingTxt = s.rating ? ` • ★ ${s.rating.toFixed(1)}` : "";
      const netTxt = s.network ? ` • ${s.network}` : "";

      return `
        <div class="bg-white/60 dark:bg-[#140d29]/60">
          <div class="px-3 py-2.5 flex items-center justify-between gap-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              ${thumbHtml}
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="font-bold text-slate-800 dark:text-slate-100 truncate">${esc(s.title)}</span>
                  ${isWatching ? `<span class="px-1.5 py-0.5 rounded bg-fuchsia-500/20 border border-fuchsia-500/40 text-fuchsia-600 dark:text-fuchsia-300 text-[9px] font-bold uppercase">Watching</span>` : ""}
                </div>
                <div class="text-[10px] text-slate-400 truncate">${esc(yr)}${esc(ratingTxt)}${esc(netTxt)}${!s.poster ? " • cover pending" : ""}</div>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${isWatching
                ? `<button type="button" ${isBulkFetching ? "disabled" : ""} onclick="adminSetSeriesStatus(${idx}, 'watched')" class="px-2 py-1 rounded border border-slate-300 dark:border-white/15 text-[10px] text-slate-500 dark:text-slate-300 hover:border-violet-400 disabled:opacity-40 disabled:cursor-not-allowed">Mark Watched</button>`
                : `<button type="button" ${isBulkFetching ? "disabled" : ""} onclick="adminSetSeriesStatus(${idx}, 'watching')" class="px-2 py-1 rounded border border-fuchsia-500/35 bg-fuchsia-500/10 text-[10px] font-bold text-fuchsia-600 dark:text-fuchsia-300 hover:bg-fuchsia-500/20 disabled:opacity-40 disabled:cursor-not-allowed">Set Watching</button>`}
              <button type="button" ${isBulkFetching ? "disabled" : ""} onclick="adminOpenSeriesPicker(${idx})" class="px-2 py-1 rounded border border-purple-200 dark:border-violet-500/25 text-[10px] text-slate-500 dark:text-violet-300/80 hover:border-violet-400 disabled:opacity-40 disabled:cursor-not-allowed">Wrong?</button>
              <button type="button" ${isBulkFetching ? "disabled" : ""} onclick="adminRemoveSeries(${idx})" class="px-2 py-1 rounded border border-rose-500/25 text-rose-500 hover:bg-rose-500/15 font-bold disabled:opacity-40 disabled:cursor-not-allowed" title="Remove">×</button>
            </div>
          </div>
          <div id="adm-series-picker-${idx}" class="hidden px-3 pb-3"></div>
        </div>`;
    }).join("");
  }
  window.renderAdminSeriesList = renderAdminSeriesList;

  window.adminAddSeries = async () => {
    if (isBulkFetching) {
      setSeriesProgress("Wait for bulk cover fetch to finish before adding shows.", true);
      return;
    }
    const input = document.getElementById("adm-new-series-query");
    const statusSel = document.getElementById("adm-new-series-status");
    const btn = document.getElementById("adm-series-add-btn");
    const query = (input?.value || "").trim();
    const targetStatus = statusSel?.value === "watching" ? "watching" : "watched";

    if (!query) {
      setSeriesProgress("Enter a show title or IMDb ID first.", true);
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = "Fetching..."; }
    setSeriesProgress(`Searching TVmaze for "${query}"...`);

    try {
      const show = await lookupTvMazeShow(query);
      const shows = getShowsList();
      if (show.id && shows.some((x) => x.tvmazeId === show.id)) {
        setSeriesProgress(`"${show.name}" is already in your list.`, true);
        return;
      }
      const mapped = mapTvMazeShow(show, targetStatus, query);
      if (targetStatus === "watching") {
        shows.forEach((s) => { s.status = "watched"; });
        shows.unshift(mapped);
      } else {
        // Place right after any watching show (or at top)
        const insertAt = shows.findIndex((s) => s.status !== "watching");
        if (insertAt === -1) shows.push(mapped);
        else shows.splice(insertAt, 0, mapped);
      }
      if (input) input.value = "";
      markDraftDirtyLocally();
      refreshAllSeriesUI();
      const msg = `✓ Added "${mapped.title}"${mapped.year ? ` (${mapped.year})` : ""} — click Save & Push to GitHub when ready.`;
      setSeriesProgress(msg);
      if (typeof window.setAdminStatus === "function") window.setAdminStatus(msg);
    } catch (err) {
      setSeriesProgress(`TVmaze lookup failed: ${err.message}`, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "+ Auto-Add"; }
    }
  };

  window.adminSetSeriesStatus = (idx, status) => {
    if (isBulkFetching) {
      setSeriesProgress("Wait for bulk cover fetch to finish first.", true);
      return;
    }
    const shows = getShowsList();
    if (!shows[idx]) return;
    if (status === "watching") {
      setSingleWatching(shows, idx);
    } else {
      shows[idx].status = "watched";
    }
    markDraftDirtyLocally();
    refreshAllSeriesUI();
    if (typeof window.setAdminStatus === "function") {
      window.setAdminStatus(status === "watching" ? `PINNED "${shows[idx].title}" AS NOW WATCHING — PUSH TO SAVE` : `MOVED "${shows[idx].title}" TO WATCHED — PUSH TO SAVE`);
    }
  };

  window.adminRemoveSeries = (idx) => {
    if (isBulkFetching) {
      setSeriesProgress("Wait for bulk cover fetch to finish first.", true);
      return;
    }
    const shows = getShowsList();
    if (!shows[idx]) return;
    const removed = shows.splice(idx, 1);
    markDraftDirtyLocally();
    refreshAllSeriesUI();
    if (typeof window.setAdminStatus === "function") {
      window.setAdminStatus(`REMOVED "${removed[0].title}" FROM DRAFT — PUSH TO SAVE`);
    }
  };

  window.adminOpenSeriesPicker = async (idx) => {
    if (isBulkFetching) {
      setSeriesProgress("Wait for bulk cover fetch to finish first.", true);
      return;
    }
    const shows = getShowsList();
    const target = shows[idx];
    const box = document.getElementById(`adm-series-picker-${idx}`);
    if (!target || !box) return;

    if (!box.classList.contains("hidden")) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }

    box.classList.remove("hidden");
    box.innerHTML = `<div class="rounded-lg border border-purple-200 dark:border-violet-500/25 bg-purple-50/70 dark:bg-[#0e091d] p-2.5 text-[10px] text-slate-400">Searching TVmaze matches for "${esc(target.query || target.title)}"...</div>`;

    try {
      const res = await tvMazeFetchJson(`${TVMAZE_BASE}/search/shows?q=${encodeURIComponent(target.query || target.title)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const results = await res.json();
      if (!Array.isArray(results) || !results.length) {
        box.innerHTML = `<div class="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-[10px] text-rose-400">No alternate matches found.</div>`;
        return;
      }

      window.__tvMazePickerCache = window.__tvMazePickerCache || {};
      const top = results.slice(0, 6).map((r) => r.show).filter(Boolean);
      window.__tvMazePickerCache[idx] = top;

      box.innerHTML = `
        <div class="rounded-lg border border-violet-500/30 bg-purple-50/90 dark:bg-[#0e091d] p-2.5 space-y-2">
          <div class="flex items-center justify-between text-[10px] text-violet-600 dark:text-violet-300 font-bold uppercase">
            <span>Pick the right show</span>
            <button type="button" onclick="document.getElementById('adm-series-picker-${idx}').classList.add('hidden')" class="text-slate-400 hover:text-white">Close</button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            ${top.map((s, rIdx) => {
              const img = toHttps(s.image?.medium || s.image?.original || null);
              const yr = s.premiered ? s.premiered.slice(0, 4) : "—";
              const net = s.network?.name || s.webChannel?.name || "";
              const ctry = s.network?.country?.code || s.webChannel?.country?.code || "";
              return `
                <button type="button" onclick="adminApplySeriesPick(${idx}, ${rIdx})"
                        class="flex items-center gap-2 p-1.5 rounded-lg border border-purple-200/80 dark:border-violet-500/20 bg-white/80 dark:bg-[#191132]/85 hover:border-fuchsia-400 text-left transition-colors">
                  ${img ? `<img src="${esc(img)}" alt="" class="w-8 aspect-[2/3] rounded object-cover shrink-0 bg-[#110b24]" onerror="this.onerror=null;this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden')"><div class="hidden w-8 aspect-[2/3] rounded bg-[#110b24] shrink-0"></div>` : `<div class="w-8 aspect-[2/3] rounded bg-[#110b24] shrink-0"></div>`}
                  <div class="min-w-0">
                    <div class="text-[11px] font-bold text-slate-800 dark:text-white truncate">${esc(s.name)}</div>
                    <div class="text-[9px] text-slate-400 truncate">${esc(yr)}${ctry ? ` • ${esc(ctry)}` : ""}${net ? ` • ${esc(net)}` : ""}</div>
                  </div>
                </button>`;
            }).join("")}
          </div>
        </div>`;
    } catch (err) {
      box.innerHTML = `<div class="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-[10px] text-rose-400">Search error: ${esc(err.message)}</div>`;
    }
  };

  window.adminApplySeriesPick = (idx, pickIdx) => {
    if (isBulkFetching) {
      setSeriesProgress("Wait for bulk cover fetch to finish first.", true);
      return;
    }
    const shows = getShowsList();
    const pickedShow = window.__tvMazePickerCache?.[idx]?.[pickIdx];
    if (!shows[idx] || !pickedShow) return;
    if (pickedShow.id && shows.some((x, i) => i !== idx && x && x.tvmazeId === pickedShow.id)) {
      setSeriesProgress(`"${pickedShow.name}" is already in your list.`, true);
      return;
    }
    const prevStatus = shows[idx].status;
    shows[idx] = mapTvMazeShow(pickedShow, prevStatus, shows[idx].query || pickedShow.name);
    markDraftDirtyLocally();
    refreshAllSeriesUI();
    setSeriesProgress(`✓ Updated to "${shows[idx].title}" (${shows[idx].year || "—"}) — click Save & Push to GitHub when ready.`);
  };

  window.adminFetchMissingSeriesCovers = async () => {
    if (isBulkFetching) return;
    const shows = getShowsList();
    const targets = shows.filter((s) => s && !s.poster && !s.posterHiRes);

    if (!targets.length) {
      setSeriesProgress("All shows already have cover art.");
      return;
    }

    isBulkFetching = true;
    renderAdminSeriesList();
    let ok = 0;
    let failed = 0;
    let skipped = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        const liveShows = getShowsList();
        const curIdx = liveShows.indexOf(target);
        if (curIdx === -1 || liveShows[curIdx].poster || liveShows[curIdx].posterHiRes) {
          skipped++;
          continue;
        }
        setSeriesProgress(`Fetching ${i + 1}/${targets.length}: ${target.title}...`);
        try {
          const show = await lookupTvMazeShow(target.imdbId || target.query || target.title, target.preferredYear, target.preferredCountry);
          const afterShows = getShowsList();
          const finalIdx = afterShows.indexOf(target);
          if (finalIdx === -1) {
            skipped++;
          } else {
            afterShows[finalIdx] = mapTvMazeShow(show, afterShows[finalIdx].status, target.query || target.title);
            ok++;
          }
        } catch (err) {
          failed++;
        }
        if (i < targets.length - 1) {
          await sleep(600); // Respect TVmaze rate limit (~20 calls / 10s)
        }
      }
    } finally {
      isBulkFetching = false;
      if (ok > 0) markDraftDirtyLocally();
      refreshAllSeriesUI();
    }

    const attempted = targets.length - skipped;
    const summaryMsg = failed > 0
      ? `✓ Fetched ${ok}/${attempted} covers (${failed} failed). Click Save & Push to GitHub to commit.`
      : `✓ Fetched all ${ok} covers from TVmaze! Click Save & Push to GitHub to commit them permanently.`;
    setSeriesProgress(summaryMsg, failed > 0 && ok === 0);
    if (typeof window.setAdminStatus === "function") window.setAdminStatus(summaryMsg);
  };

  // ---------------------------------------------------------------------------
  // INIT
  // ---------------------------------------------------------------------------
  function initHubExtras() {
    const hd = readHubData();
    activeDiscordId = parseDiscordUserId(hd?.profile?.discord);
    renderDiscordPresence();
    fetchLanyardRest();
    connectLanyardWs();
    setInterval(tickDiscordTimers, 1000);
    window.renderPortalWatching();
    window.renderSeriesView();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHubExtras);
  } else {
    initHubExtras();
  }
})();
