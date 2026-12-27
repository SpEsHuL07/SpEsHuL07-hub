// SpEsHuL07 Hub — Unified Cloudflare Worker
// Handles API endpoints (/api/faceit, /api/github-sync, /api/premier-history, /api/premier-refresh, /api/discord-app-icon),
// scheduled Premier polling (Workers KV binding: env.PREMIER_KV), and static hosting (env.ASSETS -> ./public).

const LEETIFY_BASE = "https://api-public.cs-prod.leetify.com";
const LEETIFY_TIMEOUT_MS = 10000;
const FACEIT_TIMEOUT_MS = 5000;

const KV_LATEST_KEY = "latest";
const KV_HISTORY_KEY = "history";
const MAX_HISTORY_ENTRIES = 500;

const DEFAULT_GH_OWNER = "SpEsHuL07";
const DEFAULT_GH_REPO = "SpEsHuL07-hub";
const DEFAULT_GH_BRANCH = "main";
const DEFAULT_GH_PATH = "public/hub-data.json";
const GH_COMMIT_MESSAGE = "chore(hub): update hub-data.json via Admin Panel";

const DISCORD_DETECTABLE_KV_KEY = "discord_detectable_icons_v1";
const DISCORD_API_TIMEOUT_MS = 5000;
const DISCORD_DETECTABLE_TIMEOUT_MS = 12000;
const DISCORD_DETECTABLE_MEM_TTL_MS = 60 * 60 * 1000;
const DISCORD_DETECTABLE_KV_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DISCORD_DETECTABLE_FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const DISCORD_ICON_REDIRECT_TTL_SEC = 86400;
const DISCORD_ICON_MISS_TTL_SEC = 3600;
const DISCORD_ICON_ERR_TTL_SEC = 300;
const DISCORD_USER_AGENT = "SpEsHuL07-Hub/1.0 (+https://speshul07.win)";

let discordDetectableMem = null;
let discordDetectableMemAt = 0;
let discordDetectableLastFailAt = 0;
let discordDetectableInFlight = null;

// Used ONLY as a last-resort fallback when Leetify omits mode/rank metadata.
// de_cache removed; explicit API mode signals take priority.
const NON_PREMIER_MAPS = new Set([
  "de_office", "cs_office", "de_italy", "cs_italy", "de_edin",
  "de_basalt", "de_thera", "de_mills", "de_cobblestone", "de_canals",
  "de_agency", "cs_agency", "de_zoo", "de_abbey", "de_biome", "de_subzero",
  "de_austria", "de_shipped", "de_insertion2", "de_breach", "de_tuscan",
  "de_grail", "de_jura"
]);

const WINGMAN_ONLY_MAPS = new Set([
  "de_lake", "de_shortdust", "de_shortnuke", "de_guard", "de_elysion",
  "de_calavera", "de_pitstop", "de_prime", "de_memento", "de_assembly",
  "de_palais", "de_whistle", "de_brewery", "de_dogtown"
]);

// ---------- General Helpers (Web-standard, zero Node imports) ----------

function getEnv(env, name) {
  const val = env?.[name];
  return typeof val === "string" ? val.trim() : "";
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

async function checkAuthRateLimit(request, env, scope) {
  if (!env.AUTH_RATE_LIMITER) return null;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const { success } = await env.AUTH_RATE_LIMITER.limit({ key: `${scope}:${ip}` });
  if (!success) {
    return jsonResponse(
      { error: "Too many attempts. Please wait a minute and try again." },
      429,
      { "Retry-After": "60" }
    );
  }
  return null;
}

function toNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pickNum(obj, keys) {
  for (const k of keys) {
    const n = toNum(obj?.[k]);
    if (n !== null) return n;
  }
  return null;
}

function normalizeScoreString(raw) {
  if (!raw) return null;
  const parts = String(raw).split(/[/:]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2 && !Number.isNaN(Number(parts[0])) && !Number.isNaN(Number(parts[1]))) {
    return `${parts[0]} : ${parts[1]}`;
  }
  return String(raw);
}

function toIsoTimestamp(val) {
  if (!val) return null;
  if (typeof val === "number") {
    return new Date(val > 1e12 ? val : val * 1000).toISOString();
  }
  const n = Number(val);
  if (Number.isFinite(n) && /^\d+$/.test(String(val))) {
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  const t = Date.parse(String(val));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FACEIT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function safeEquals(a, b) {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) diff |= viewA[i] ^ viewB[i];
  return diff === 0;
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// ---------- Shared Leetify Match Parser & Classifier ----------

function parseLeetifyMatch(m, steam64Id) {
  const rawMap = String(m?.map_name ?? m?.mapName ?? m?.map ?? "");
  const mapLower = rawMap.toLowerCase();
  const rawSource = String(
    m?.data_source ?? m?.dataSource ?? m?.matchmaking_type ?? m?.match_type ?? ""
  ).toLowerCase();
  const rawGameMode = String(m?.game_mode ?? m?.gameMode ?? "").toLowerCase();
  const statsArr = Array.isArray(m?.stats) ? m.stats : [];
  const myStats =
    statsArr.find((p) => p && String(p.steam64_id) === String(steam64Id)) ||
    (!Array.isArray(m?.stats) && m?.stats ? m.stats : m);
  const myTeamNum = myStats?.initial_team_number ?? myStats?.team_number ?? null;

  let myScore = null;
  let enemyScore = null;
  if (Array.isArray(m?.team_scores) && m.team_scores.length >= 2) {
    const first = m.team_scores[0];
    const second = m.team_scores[1];
    if (typeof first === "object" && first && typeof first.score === "number") {
      if (myTeamNum !== null) {
        const mine = m.team_scores.find((t) => t && t.team_number === myTeamNum);
        const opp = m.team_scores.find((t) => t && t.team_number !== myTeamNum);
        if (mine && opp) {
          myScore = mine.score;
          enemyScore = opp.score;
        }
      }
      if (myScore === null) {
        myScore = first.score;
        enemyScore = second.score;
      }
    } else if (typeof first === "number" && typeof second === "number") {
      myScore = first;
      enemyScore = second;
    }
  } else if (Array.isArray(m?.scores) && m.scores.length >= 2) {
    myScore = toNum(m.scores[0]);
    enemyScore = toNum(m.scores[1]);
  }

  let outcomeLower = null;
  const rawOutcome = String(m?.outcome ?? m?.result ?? myStats?.outcome ?? "").toLowerCase();
  if (rawOutcome.startsWith("w") || m?.win === true) outcomeLower = "w";
  else if (rawOutcome.startsWith("l") || m?.win === false) outcomeLower = "l";
  else if (rawOutcome.startsWith("t") || rawOutcome.startsWith("d")) outcomeLower = "t";
  else if (typeof myScore === "number" && typeof enemyScore === "number") {
    outcomeLower = myScore > enemyScore ? "w" : myScore < enemyScore ? "l" : "t";
  }

  const rankType = myStats?.rank_type ?? m?.rank_type ?? null;
  const matchRank = toNum(
    myStats?.rank ?? m?.rank ?? m?.rank_after ?? m?.skill_level ?? myStats?.skill_level
  );
  const rating = matchRank !== null && matchRank >= 1000 ? matchRank : null;
  const players = statsArr.length;
  const maxRoundScore =
    typeof myScore === "number" && typeof enemyScore === "number"
      ? Math.max(myScore, enemyScore)
      : 0;
  const canBeWingman = maxRoundScore <= 9;
  const hasOvertime = maxRoundScore > 13;

  // Priority: explicit API tags & rank signals FIRST; NON_PREMIER_MAPS only as last-resort fallback.
  let mode = "unknown";
  if (rawSource.includes("faceit") || rawGameMode.includes("faceit")) {
    mode = "faceit";
  } else if (
    rawSource.includes("wingman") ||
    rawGameMode.includes("wingman") ||
    rankType === 7 ||
    m?.is_wingman === true ||
    m?.team_size === 2 ||
    (players >= 2 && players <= 4) ||
    (canBeWingman && WINGMAN_ONLY_MAPS.has(mapLower))
  ) {
    mode = "wingman";
  } else if (
    rawSource.includes("competitive") ||
    rawGameMode.includes("competitive") ||
    rankType === 12 ||
    (matchRank !== null && matchRank >= 1 && matchRank <= 18)
  ) {
    mode = "comp";
  } else if (
    rawSource.includes("premier") ||
    rawGameMode.includes("premier") ||
    rankType === 11 ||
    rating !== null ||
    hasOvertime
  ) {
    mode = "premier";
  } else if (NON_PREMIER_MAPS.has(mapLower)) {
    mode = "comp";
  } else if (rawSource === "matchmaking") {
    mode = "premier";
  }

  const kills = pickNum(myStats, ["total_kills", "kills"]);
  const deaths = pickNum(myStats, ["total_deaths", "deaths"]);
  const id = m?.id ?? m?.game_id ?? m?.gameId ?? null;
  const score =
    typeof myScore === "number" && typeof enemyScore === "number"
      ? `${myScore} : ${enemyScore}`
      : normalizeScoreString(m?.score);
  const finishedAt = toIsoTimestamp(m?.finished_at ?? m?.finishedAt ?? m?.created_at);

  return {
    id: id ? String(id) : null,
    rawMap,
    source: rawSource || "unknown",
    mode,
    outcomeLower,
    outcomeUpper: outcomeLower ? outcomeLower.toUpperCase() : "T",
    score,
    kills,
    deaths,
    kd:
      pickNum(myStats, ["kd_ratio"]) ??
      (kills !== null && deaths !== null && deaths > 0 ? kills / deaths : null),
    adr: pickNum(myStats, ["dpr", "adr"]),
    hs: pickNum(myStats, ["accuracy_head"]),
    aimAcc: pickNum(myStats, ["accuracy_enemy_spotted"]),
    flashPer: pickNum(myStats, ["flashbang_hit_foe_per_flashbang"]),
    heDmg: pickNum(myStats, ["he_foes_damage_avg"]),
    rating,
    leetifyRating: myStats?.leetify_rating ?? m?.leetify_rating ?? null,
    hasBannedPlayer: Boolean(m?.has_banned_player),
    finishedAt,
    dbg: `src=${rawSource || "-"} rank_type=${rankType} rank=${matchRank} players=${players}`,
  };
}

function normalizeLeetifyMatch(m, steam64Id) {
  const p = parseLeetifyMatch(m, steam64Id);
  return {
    id: p.id,
    map: p.rawMap || "unknown",
    source: p.source,
    mode: p.mode,
    outcome: p.outcomeUpper,
    score: p.score,
    kills: p.kills,
    deaths: p.deaths,
    kd: p.kd,
    adr: p.adr,
    hs: p.hs,
    aimAcc: p.aimAcc,
    flashPer: p.flashPer,
    heDmg: p.heDmg,
    rating: p.rating,
    // Premier deltas come solely from /api/premier-history (Workers KV)
    ratingDelta: null,
    leetifyRating: p.leetifyRating,
    hasBannedPlayer: p.hasBannedPlayer,
    finishedAt: p.finishedAt,
    dbg: p.dbg,
  };
}

// ---------- Leetify Snapshot Helper ----------

function extractPremierRating(profile) {
  const candidates = [
    profile?.ranks?.premier,
    profile?.ranks?.cs2_premier,
    profile?.premier_rating,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.round(val);
    if (typeof val === "object" && val !== null) {
      const nested = val.rating ?? val.elo ?? val.value;
      if (typeof nested === "number" && Number.isFinite(nested) && nested > 0) {
        return Math.round(nested);
      }
    }
  }
  return null;
}

function extractPremierMatches(rawMatches, steam64Id) {
  const list = Array.isArray(rawMatches)
    ? rawMatches
    : Array.isArray(rawMatches?.matches)
    ? rawMatches.matches
    : [];
  if (list.length === 0) return [];

  return list
    .map((m) => parseLeetifyMatch(m, steam64Id))
    .filter((p) => p.mode === "premier")
    .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0))
    .map((p) => ({
      matchId: p.id,
      map: p.rawMap || null,
      finishedAt: p.finishedAt,
      outcome: p.outcomeLower,
      score: p.score,
    }));
}

async function leetifyFetch(path, apiKey) {
  const headers = { Accept: "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers._leetify_key = apiKey;
  }

  const res = await fetchWithTimeout(
    `${LEETIFY_BASE}${path}`,
    { method: "GET", headers },
    LEETIFY_TIMEOUT_MS
  );
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`Leetify ${path} returned HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchPremierSnapshot(env) {
  const steamId = getEnv(env, "STEAM_ID_64");
  const apiKey = getEnv(env, "LEETIFY_API_KEY");

  if (!steamId) throw new Error("Missing required Worker variable: STEAM_ID_64");
  if (!apiKey) throw new Error("Missing required Worker secret: LEETIFY_API_KEY");

  const profile = await leetifyFetch(
    `/v3/profile?steam64_id=${encodeURIComponent(steamId)}`,
    apiKey
  );
  const rating = extractPremierRating(profile);

  let premierMatches = [];
  try {
    const matches = await leetifyFetch(
      `/v3/profile/matches?steam64_id=${encodeURIComponent(steamId)}`,
      apiKey
    );
    premierMatches = extractPremierMatches(matches, steamId);
  } catch (err) {
    console.warn("Non-fatal error fetching /v3/profile/matches:", err.message);
  }

  if (premierMatches.length === 0 && Array.isArray(profile?.recent_matches)) {
    premierMatches = extractPremierMatches(profile.recent_matches, steamId);
  }

  return {
    rating,
    latestMatch: premierMatches[0] ?? null,
    recentPremierMatches: premierMatches,
    polledAt: new Date().toISOString(),
  };
}

// ---------- Workers KV Premier Store ----------

async function readPremierData(env) {
  const [latest, history] = await Promise.all([
    env.PREMIER_KV.get(KV_LATEST_KEY, { type: "json" }),
    env.PREMIER_KV.get(KV_HISTORY_KEY, { type: "json" }),
  ]);
  return {
    latest: latest ?? null,
    history: Array.isArray(history) ? history : [],
  };
}

async function recordPremierSnapshot(env, snapshot) {
  const { latest: prevLatest, history: prevHistory } = await readPremierData(env);
  const nowIso = snapshot.polledAt ?? new Date().toISOString();

  if (typeof snapshot.rating !== "number" || !Number.isFinite(snapshot.rating)) {
    const nextLatest = {
      ...(prevLatest ?? {}),
      currentRating: prevLatest?.currentRating ?? null,
      rankStatus: "unranked_or_expired",
      lastPolledAt: nowIso,
    };
    await env.PREMIER_KV.put(KV_LATEST_KEY, JSON.stringify(nextLatest));
    return {
      updatedHistory: false,
      backfilledCount: 0,
      delta: null,
      latest: nextLatest,
      historyCount: prevHistory.length,
    };
  }

  const rating = Math.round(snapshot.rating);
  const lastPoint = prevHistory.length > 0 ? prevHistory[prevHistory.length - 1] : null;
  const rawMatch = snapshot.latestMatch ?? null;
  const recentPremierMatches = Array.isArray(snapshot.recentPremierMatches)
    ? snapshot.recentPremierMatches
    : rawMatch
    ? [rawMatch]
    : [];

  const isAlreadyAttributed =
    Boolean(rawMatch?.matchId) &&
    prevHistory.some((p) => p?.matchId && String(p.matchId) === String(rawMatch.matchId));
  const matchMeta = isAlreadyAttributed ? null : rawMatch;

  let updatedHistory = false;
  let historyDirty = false;
  let delta = null;
  let nextHistory = [...prevHistory];

  if (!lastPoint || lastPoint.rating !== rating) {
    delta = lastPoint ? rating - lastPoint.rating : null;
    nextHistory.push({
      ts: nowIso,
      rating,
      delta,
      matchId: matchMeta?.matchId ?? null,
      map: matchMeta?.map ?? null,
      score: matchMeta?.score ?? null,
      outcome: matchMeta?.outcome ?? null,
      matchFinishedAt: matchMeta?.finishedAt ?? null,
      source: lastPoint ? "leetify_poll" : "baseline",
    });
    if (nextHistory.length > MAX_HISTORY_ENTRIES) {
      nextHistory = nextHistory.slice(nextHistory.length - MAX_HISTORY_ENTRIES);
    }
    updatedHistory = true;
    historyDirty = true;
  } else if (
    lastPoint &&
    lastPoint.source !== "baseline" &&
    !lastPoint.matchId &&
    matchMeta?.matchId
  ) {
    nextHistory[nextHistory.length - 1] = {
      ...lastPoint,
      matchId: matchMeta.matchId,
      map: matchMeta.map ?? lastPoint.map ?? null,
      score: matchMeta.score ?? lastPoint.score ?? null,
      outcome: matchMeta.outcome ?? lastPoint.outcome ?? null,
      matchFinishedAt: matchMeta.finishedAt ?? lastPoint.matchFinishedAt ?? null,
    };
    historyDirty = true;
  }

  // Self-healing backfill: repairs earlier missing "—" rows (e.g. de_cache games)
  // when an unattributed Premier match fits the timestamp window & W/L direction.
  let backfilledCount = 0;
  if (recentPremierMatches.length > 0 && nextHistory.length > 1) {
    const usedMatchIds = new Set(
      nextHistory.filter((p) => p?.matchId).map((p) => String(p.matchId))
    );
    const BUFFER_MS = 15 * 60 * 1000;

    for (let i = 1; i < nextHistory.length; i++) {
      const entry = nextHistory[i];
      if (!entry || entry.source === "baseline" || entry.matchId) continue;

      const entryTs = Date.parse(entry.ts);
      const prevTs = Date.parse(nextHistory[i - 1]?.ts);
      if (!Number.isFinite(entryTs) || !Number.isFinite(prevTs)) continue;

      const expectedOutcome =
        typeof entry.delta === "number"
          ? entry.delta > 0 ? "w" : entry.delta < 0 ? "l" : "t"
          : null;

      let bestMatch = null;
      let bestDiff = Infinity;

      for (const m of recentPremierMatches) {
        if (!m?.matchId || usedMatchIds.has(String(m.matchId))) continue;
        if (expectedOutcome && m.outcome && m.outcome !== expectedOutcome) continue;

        const mTs = Date.parse(m.finishedAt);
        if (!Number.isFinite(mTs)) continue;

        if (mTs >= prevTs - BUFFER_MS && mTs <= entryTs + BUFFER_MS) {
          const diff = Math.abs(entryTs - mTs);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestMatch = m;
          }
        }
      }

      if (bestMatch) {
        nextHistory[i] = {
          ...entry,
          matchId: bestMatch.matchId,
          map: bestMatch.map ?? entry.map ?? null,
          score: bestMatch.score ?? entry.score ?? null,
          outcome: bestMatch.outcome ?? entry.outcome ?? null,
          matchFinishedAt: bestMatch.finishedAt ?? entry.matchFinishedAt ?? null,
        };
        usedMatchIds.add(String(bestMatch.matchId));
        backfilledCount++;
        historyDirty = true;
      }
    }
  }

  if (historyDirty) {
    await env.PREMIER_KV.put(KV_HISTORY_KEY, JSON.stringify(nextHistory));
  }

  const allRatings = nextHistory.map((p) => p.rating).filter((r) => typeof r === "number");
  const peakRating = allRatings.length > 0 ? Math.max(...allRatings) : rating;
  const lowestRating = allRatings.length > 0 ? Math.min(...allRatings) : rating;
  const latestPoint = nextHistory[nextHistory.length - 1];

  const nextLatest = {
    currentRating: rating,
    rankStatus: "ranked",
    peakRating,
    lowestRating,
    lastChange: typeof latestPoint?.delta === "number" ? latestPoint.delta : null,
    lastChangeAt: latestPoint?.ts ?? nowIso,
    lastMatchId: latestPoint?.matchId ?? prevLatest?.lastMatchId ?? null,
    lastMap: latestPoint?.map ?? prevLatest?.lastMap ?? null,
    lastPolledAt: nowIso,
    totalPoints: nextHistory.length,
  };

  await env.PREMIER_KV.put(KV_LATEST_KEY, JSON.stringify(nextLatest));

  return {
    updatedHistory,
    backfilledCount,
    delta,
    latest: nextLatest,
    historyCount: nextHistory.length,
  };
}

function computeWindowDelta(history, currentRating, windowMs, nowMs) {
  if (typeof currentRating !== "number" || history.length === 0) return null;
  const cutoff = nowMs - windowMs;
  let baseline = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const t = Date.parse(history[i].ts);
    if (Number.isFinite(t) && t <= cutoff) {
      baseline = history[i];
      break;
    }
  }
  if (!baseline) baseline = history[0];
  return currentRating - baseline.rating;
}

function buildPublicPayload(data, limit = 100) {
  const { latest, history } = data;
  if (!latest && history.length === 0) {
    return {
      hasData: false,
      currentRating: null,
      rankStatus: "pending_first_poll",
      peakRating: null,
      lowestRating: null,
      lastChange: null,
      delta24h: null,
      delta7d: null,
      lastPolledAt: null,
      lastChangeAt: null,
      lastMap: null,
      totalPoints: 0,
      history: [],
    };
  }

  const nowMs = Date.now();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const currentRating = latest?.currentRating ?? history[history.length - 1]?.rating ?? null;

  return {
    hasData: true,
    currentRating,
    rankStatus: latest?.rankStatus ?? "ranked",
    peakRating: latest?.peakRating ?? currentRating,
    lowestRating: latest?.lowestRating ?? currentRating,
    lastChange: typeof latest?.lastChange === "number" ? latest.lastChange : null,
    delta24h: computeWindowDelta(history, currentRating, 24 * 60 * 60 * 1000, nowMs),
    delta7d: computeWindowDelta(history, currentRating, 7 * 24 * 60 * 60 * 1000, nowMs),
    lastPolledAt: latest?.lastPolledAt ?? null,
    lastChangeAt: latest?.lastChangeAt ?? null,
    lastMap: latest?.lastMap ?? null,
    totalPoints: history.length,
    history: history.slice(-safeLimit),
  };
}

// ---------- Endpoint: /api/faceit ----------

async function handleFaceit(request, env) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=120",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  const FACEIT_API_KEY = getEnv(env, "FACEIT_API_KEY");
  const FACEIT_NICKNAME = getEnv(env, "FACEIT_NICKNAME") || "SpEsHuL07";
  const STEAM_ID_64 = getEnv(env, "STEAM_ID_64") || "76561199036391901";
  const LEETIFY_API_KEY = getEnv(env, "LEETIFY_API_KEY");
  const ENV_PREMIER_RATING = getEnv(env, "PREMIER_RATING") || null;

  const responsePayload = {
    level: null,
    elo: null,
    profileUrl: `https://www.faceit.com/en/players/${encodeURIComponent(FACEIT_NICKNAME || "SpEsHuL07")}`,
    premierRating: ENV_PREMIER_RATING,
    leetify: null,
    faceitMatches: [],
    warnings: [],
    error: null,
  };

  const fetchFaceit = async () => {
    if (!FACEIT_API_KEY || FACEIT_API_KEY.startsWith("your_")) {
      responsePayload.warnings.push("FACEIT_API_KEY not set");
      return;
    }

    const authHeaders = {
      Authorization: `Bearer ${FACEIT_API_KEY}`,
      Accept: "application/json",
    };

    let playerData = null;
    if (FACEIT_NICKNAME && !FACEIT_NICKNAME.startsWith("your_")) {
      const nickRes = await fetchWithTimeout(
        `https://open.faceit.com/data/v4/players?nickname=${encodeURIComponent(FACEIT_NICKNAME)}&game=cs2`,
        { headers: authHeaders }
      );
      if (nickRes.ok) playerData = await nickRes.json();
    }

    if (!playerData && STEAM_ID_64) {
      const steamRes = await fetchWithTimeout(
        `https://open.faceit.com/data/v4/players?game=cs2&game_player_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: authHeaders }
      );
      if (!steamRes.ok) throw new Error(`FACEIT API ${steamRes.status}`);
      playerData = await steamRes.json();
    }

    if (!playerData) throw new Error("FACEIT player not found");

    const cs2 = playerData.games?.cs2 || {};
    responsePayload.level = cs2.skill_level ?? null;
    responsePayload.elo = toNum(cs2.faceit_elo);
    if (playerData.faceit_url) {
      responsePayload.profileUrl = playerData.faceit_url.replace("{lang}", "en");
    } else if (playerData.nickname) {
      responsePayload.profileUrl = `https://www.faceit.com/en/players/${encodeURIComponent(playerData.nickname)}`;
    }

    if (!playerData.player_id) return;

    const pid = encodeURIComponent(playerData.player_id);
    const [histSettled, statsSettled, eloHistSettled] = await Promise.allSettled([
      fetchWithTimeout(`https://open.faceit.com/data/v4/players/${pid}/history?game=cs2&limit=30`, {
        headers: authHeaders,
      }),
      fetchWithTimeout(`https://open.faceit.com/data/v4/players/${pid}/games/cs2/stats?limit=30`, {
        headers: authHeaders,
      }),
      fetchWithTimeout(`https://api.faceit.com/stats/v1/stats/time/users/${pid}/games/cs2?size=30`, {
        headers: { Accept: "application/json" },
      }),
    ]);

    const mergedById = new Map();
    const upsert = (id, patch) => {
      if (!id) return;
      const existing = mergedById.get(id) || {
        matchId: id,
        map: null,
        score: null,
        outcome: "T",
        kills: null,
        deaths: null,
        elo: null,
        eloDelta: null,
        finishedAt: null,
      };
      for (const [k, v] of Object.entries(patch)) {
        if (v !== null && v !== undefined && v !== "") {
          if (k === "outcome" && v === "T" && existing.outcome !== "T") continue;
          if (k === "score" && existing.score) continue;
          existing[k] = v;
        }
      }
      mergedById.set(id, existing);
    };

    if (histSettled.status === "fulfilled" && histSettled.value.ok) {
      const histData = await histSettled.value.json();
      for (const item of histData.items || []) {
        const matchId = item.match_id;
        const winnerFaction = item.results?.winner;
        const inFaction1 = (item.teams?.faction1?.players || []).some(
          (p) => p.player_id === playerData.player_id
        );
        const playerFaction = inFaction1 ? "faction1" : "faction2";
        const s1 = item.results?.score?.faction1;
        const s2 = item.results?.score?.faction2;
        const myScore = inFaction1 ? s1 : s2;
        const oppScore = inFaction1 ? s2 : s1;
        upsert(matchId, {
          map: item.voting?.map?.pick?.[0] || null,
          score: myScore !== undefined && oppScore !== undefined ? `${myScore} : ${oppScore}` : null,
          outcome: winnerFaction ? (winnerFaction === playerFaction ? "W" : "L") : "T",
          finishedAt: toIsoTimestamp(item.finished_at),
        });
      }
    }

    if (statsSettled.status === "fulfilled" && statsSettled.value.ok) {
      const statsData = await statsSettled.value.json();
      for (const row of statsData.items || []) {
        const s = row?.stats || {};
        const matchId = s["Match Id"] || s.match_id;
        const resultVal = String(s["Result"] ?? "");
        upsert(matchId, {
          map: s["Map"] || null,
          score: normalizeScoreString(s["Score"]),
          kills: toNum(s["Kills"]),
          deaths: toNum(s["Deaths"]),
          outcome: resultVal === "1" ? "W" : resultVal === "0" ? "L" : "T",
          finishedAt: toIsoTimestamp(s["Match Finished At"]),
        });
      }
    }

    if (eloHistSettled.status === "fulfilled" && eloHistSettled.value.ok) {
      try {
        const eloRows = await eloHistSettled.value.json();
        if (Array.isArray(eloRows)) {
          for (const row of eloRows) {
            const matchId = row?.matchId || row?.match_id;
            const resFlag = String(row?.i10 ?? "");
            upsert(matchId, {
              map: row?.i1 || null,
              score: normalizeScoreString(row?.i18),
              kills: toNum(row?.i6),
              deaths: toNum(row?.i8),
              elo: toNum(row?.elo),
              outcome: resFlag === "1" ? "W" : resFlag === "0" ? "L" : "T",
              finishedAt: toIsoTimestamp(row?.updated_at || row?.created_at || row?.date),
            });
          }
        }
      } catch {
        // Non-fatal if stats v1 format changes or is blocked
      }
    }

    const allFaceitMatches = Array.from(mergedById.values())
      .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0));

    if (allFaceitMatches.length > 0 && allFaceitMatches[0].elo === null && responsePayload.elo !== null) {
      allFaceitMatches[0].elo = responsePayload.elo;
    }

    allFaceitMatches.forEach((m, i) => {
      const prev = allFaceitMatches[i + 1];
      m.eloDelta = prev && m.elo !== null && prev.elo !== null ? m.elo - prev.elo : null;
    });

    responsePayload.faceitMatches = allFaceitMatches.slice(0, 30);
  };

  const fetchLeetify = async () => {
    const leetifyHeaders = { Accept: "application/json" };
    if (LEETIFY_API_KEY && !LEETIFY_API_KEY.startsWith("your_")) {
      leetifyHeaders.Authorization = `Bearer ${LEETIFY_API_KEY}`;
      leetifyHeaders._leetify_key = LEETIFY_API_KEY;
    }

    const [profRes, matchRes] = await Promise.all([
      fetchWithTimeout(
        `${LEETIFY_BASE}/v3/profile?steam64_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: leetifyHeaders }
      ),
      fetchWithTimeout(
        `${LEETIFY_BASE}/v3/profile/matches?steam64_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: leetifyHeaders }
      ),
    ]);

    if (!profRes.ok) {
      if (profRes.status === 401 || profRes.status === 403) {
        throw new Error("LEETIFY_API_KEY missing or invalid");
      }
      if (profRes.status === 404) {
        throw new Error("Leetify profile private or not found");
      }
      throw new Error(`Leetify API ${profRes.status}`);
    }

    const pData = await profRes.json();
    const mData = matchRes.ok ? await matchRes.json() : [];
    const allRawMatches = Array.isArray(mData)
      ? mData
      : Array.isArray(mData.matches)
      ? mData.matches
      : pData.recent_matches || [];

    const normalizedMatches = allRawMatches
      .map((m) => normalizeLeetifyMatch(m, STEAM_ID_64))
      .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0))
      .slice(0, 30);

    const livePremier = toNum(pData?.ranks?.premier ?? pData?.ranks?.premier_rank);
    const latestMatchPremier =
      normalizedMatches.find(
        (m) => m.mode === "premier" && typeof m.rating === "number" && m.rating >= 1000
      )?.rating ?? null;

    if (livePremier !== null && livePremier > 0) {
      responsePayload.premierRating = livePremier;
    } else if (latestMatchPremier !== null) {
      responsePayload.premierRating = latestMatchPremier;
    }

    responsePayload.leetify = {
      name: pData.name || FACEIT_NICKNAME || "SpEsHuL07",
      winrate: pData.winrate ?? null,
      totalMatches: pData.total_matches ?? null,
      ranks: pData.ranks || {},
      rating: pData.rating || {},
      recentMatches: normalizedMatches,
    };
  };

  const [faceitSettled, leetifySettled] = await Promise.allSettled([
    fetchFaceit(),
    fetchLeetify(),
  ]);

  if (faceitSettled.status === "rejected") {
    responsePayload.warnings.push(faceitSettled.reason?.message || "FACEIT fetch failed");
  }
  if (leetifySettled.status === "rejected") {
    responsePayload.warnings.push(leetifySettled.reason?.message || "Leetify fetch failed");
  }

  const faceitAsRecent = responsePayload.faceitMatches.map((fm) => ({
    id: null,
    map: fm.map || "unknown",
    source: "faceit",
    mode: "faceit",
    outcome: fm.outcome || "T",
    score: fm.score || null,
    kills: fm.kills,
    deaths: fm.deaths,
    kd:
      fm.kills !== null && fm.deaths !== null && fm.deaths > 0
        ? fm.kills / fm.deaths
        : null,
    adr: null,
    hs: null,
    aimAcc: null,
    flashPer: null,
    heDmg: null,
    rating: fm.elo,
    ratingDelta: fm.eloDelta,
    leetifyRating: null,
    hasBannedPlayer: false,
    finishedAt: fm.finishedAt,
  }));

  if (responsePayload.leetify) {
    const hasLeetifyFaceit = responsePayload.leetify.recentMatches.some(
      (m) => m.mode === "faceit"
    );
    if (!hasLeetifyFaceit && faceitAsRecent.length > 0) {
      responsePayload.leetify.recentMatches = [
        ...responsePayload.leetify.recentMatches,
        ...faceitAsRecent,
      ].sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0));
    }
  } else if (faceitAsRecent.length > 0) {
    responsePayload.leetify = {
      name: FACEIT_NICKNAME || "SpEsHuL07",
      winrate: null,
      totalMatches: null,
      ranks: {},
      rating: {},
      recentMatches: faceitAsRecent,
    };
  }

  if (
    responsePayload.level === null &&
    responsePayload.elo === null &&
    !responsePayload.leetify &&
    responsePayload.warnings.length > 0
  ) {
    responsePayload.error = responsePayload.warnings.join(" | ");
    headers["Cache-Control"] = "no-store";
  }

  return new Response(JSON.stringify(responsePayload), { status: 200, headers });
}

// ---------- Endpoint: /api/github-sync ----------

function getGhDefaults(env) {
  return {
    owner: getEnv(env, "GITHUB_OWNER") || DEFAULT_GH_OWNER,
    repo: getEnv(env, "GITHUB_REPO") || DEFAULT_GH_REPO,
    branch: getEnv(env, "GITHUB_BRANCH") || DEFAULT_GH_BRANCH,
    path: getEnv(env, "GITHUB_PATH") || DEFAULT_GH_PATH,
  };
}

function isValidGhName(val) {
  return typeof val === "string" && /^[A-Za-z0-9._-]+$/.test(val);
}

function sanitizeJsonPath(rawPath, fallback) {
  const candidate = String(rawPath || fallback || DEFAULT_GH_PATH)
    .trim()
    .replace(/^\/+/, "");
  if (
    !candidate ||
    candidate.includes("..") ||
    candidate.includes("\\") ||
    !/^[A-Za-z0-9._/-]+\.json$/i.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

function encodeRepoPath(filePath) {
  return filePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function ghHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "speshul07-hub-worker",
    ...extra,
  };
}

async function handleGithubSync(request, env) {
  const defaults = getGhDefaults(env);
  const token = getEnv(env, "GITHUB_TOKEN");
  const expectedPin = getEnv(env, "ADMIN_PIN");

  if (request.method === "GET") {
    return jsonResponse({
      owner: defaults.owner,
      repo: defaults.repo,
      branch: defaults.branch,
      path: defaults.path,
      tokenConfigured: Boolean(token),
      pinConfigured: Boolean(expectedPin),
    });
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const limited = await checkAuthRateLimit(request, env, "github-sync");
  if (limited) return limited;

  if (!expectedPin) {
    return jsonResponse(
      {
        error:
          "ADMIN_PIN is not configured in Cloudflare Worker Secrets. Add ADMIN_PIN alongside GITHUB_TOKEN to enable server-side GitHub sync.",
      },
      403
    );
  }

  const providedPin = (request.headers.get("x-admin-pin") ?? "").trim();
  if (!providedPin || !(await safeEquals(providedPin, expectedPin))) {
    return jsonResponse({ error: "Incorrect Admin PIN" }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const action = String(body?.action || "").trim().toLowerCase();

  if (action === "verify") {
    return jsonResponse({
      ok: true,
      tokenConfigured: Boolean(token),
      owner: defaults.owner,
      repo: defaults.repo,
      branch: defaults.branch,
      path: defaults.path,
    });
  }

  if (!token) {
    return jsonResponse(
      { error: "GITHUB_TOKEN is not configured in Cloudflare Worker Secrets." },
      500
    );
  }

  const reqOwner = String(body?.owner || defaults.owner).trim();
  const reqRepo = String(body?.repo || defaults.repo).trim();
  const branch = String(body?.branch || defaults.branch).trim() || defaults.branch;
  let filePath = sanitizeJsonPath(body?.path, defaults.path);

  if (!isValidGhName(reqOwner) || !isValidGhName(reqRepo)) {
    return jsonResponse({ error: "Invalid GitHub owner or repository name." }, 400);
  }
  if (
    reqOwner.toLowerCase() !== defaults.owner.toLowerCase() ||
    reqRepo.toLowerCase() !== defaults.repo.toLowerCase()
  ) {
    return jsonResponse(
      {
        error: `Server token is scoped to ${defaults.owner}/${defaults.repo}. Update GITHUB_OWNER/GITHUB_REPO in Worker variables if you want to target a different repo.`,
      },
      400
    );
  }
  if (!filePath) {
    return jsonResponse(
      { error: "JSON file path must be a safe relative .json path (e.g. public/hub-data.json)." },
      400
    );
  }
  // Automatically redirect legacy root hub-data.json saves to public/hub-data.json
  if (filePath === "hub-data.json" && defaults.path === "public/hub-data.json") {
    filePath = defaults.path;
  }

  const owner = defaults.owner;
  const repo = defaults.repo;

  if (action === "test") {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { headers: ghHeaders(token) }
      );
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        return jsonResponse({ error: errJson.message || `GitHub HTTP ${res.status}` }, res.status);
      }
      const repoInfo = await res.json();
      const canPush = repoInfo.permissions ? Boolean(repoInfo.permissions.push) : true;
      return jsonResponse({
        ok: true,
        fullName: repoInfo.full_name,
        canPush,
        defaultBranch: repoInfo.default_branch,
      });
    } catch (err) {
      return jsonResponse({ error: `GitHub connection failed: ${err.message}` }, 502);
    }
  }

  if (action === "push") {
    const data = body?.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return jsonResponse({ error: "Missing or invalid hub data object." }, 400);
    }

    const encodedPath = encodeRepoPath(filePath);
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;

    try {
      let existingSha = null;
      const getRes = await fetch(
        `${apiUrl}?ref=${encodeURIComponent(branch)}`,
        { headers: ghHeaders(token) }
      );
      if (getRes.ok) {
        const existingFile = await getRes.json();
        existingSha = existingFile.sha || null;
      } else if (getRes.status !== 404) {
        const errJson = await getRes.json().catch(() => ({}));
        return jsonResponse(
          { error: errJson.message || `Lookup failed (HTTP ${getRes.status})` },
          getRes.status
        );
      }

      const jsonPretty = JSON.stringify(data, null, 2) + "\n";
      const commitPayload = {
        message: GH_COMMIT_MESSAGE,
        content: utf8ToBase64(jsonPretty),
        branch,
      };
      if (existingSha) commitPayload.sha = existingSha;

      const putRes = await fetch(apiUrl, {
        method: "PUT",
        headers: ghHeaders(token, { "Content-Type": "application/json" }),
        body: JSON.stringify(commitPayload),
      });

      if (!putRes.ok) {
        const errJson = await putRes.json().catch(() => ({}));
        return jsonResponse(
          { error: errJson.message || `Push failed (HTTP ${putRes.status})` },
          putRes.status
        );
      }

      const result = await putRes.json();
      const shortSha = result.commit?.sha ? result.commit.sha.slice(0, 7) : "OK";
      return jsonResponse({
        ok: true,
        sha: shortSha,
        fullName: `${owner}/${repo}`,
        path: filePath,
        branch,
      });
    } catch (err) {
      return jsonResponse({ error: `Push failed: ${err.message}` }, 502);
    }
  }

  return jsonResponse({ error: "Unsupported action" }, 400);
}

// ---------- Endpoint: /api/premier-history ----------

async function handlePremierHistory(request, env) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const url = new URL(request.url);
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : 100;
    const data = await readPremierData(env);
    const payload = buildPublicPayload(data, limit);

    return jsonResponse(payload, 200, {
      "Cache-Control": "public, max-age=60, stale-while-revalidate=120",
    });
  } catch (err) {
    console.error("premier-history error:", err.message);
    return jsonResponse({ error: "Failed to load Premier history" }, 500);
  }
}

// ---------- Endpoint: /api/premier-refresh ----------

async function handlePremierRefresh(request, env) {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const limited = await checkAuthRateLimit(request, env, "premier-refresh");
  if (limited) return limited;

  const expectedToken = getEnv(env, "ADMIN_REFRESH_TOKEN");
  const providedToken = (request.headers.get("x-refresh-token") ?? "").trim();

  if (!expectedToken || !(await safeEquals(providedToken, expectedToken))) {
    return jsonResponse({ error: "Forbidden" }, 403);
  }

  try {
    const snapshot = await fetchPremierSnapshot(env);
    const result = await recordPremierSnapshot(env, snapshot);
    const data = await readPremierData(env);
    const payload = buildPublicPayload(data, 100);

    return jsonResponse({
      ok: true,
      updatedHistory: result.updatedHistory,
      backfilledCount: result.backfilledCount,
      delta: result.delta,
      ...payload,
    });
  } catch (err) {
    console.error("premier-refresh error:", err.message);
    return jsonResponse({ error: err.message }, 500);
  }
}

// ---------- Scheduled Cron Handler ----------

async function runPollPremier(env, cronLabel = "*/15 * * * *") {
  const snapshot = await fetchPremierSnapshot(env);
  const result = await recordPremierSnapshot(env, snapshot);

  console.log(
    JSON.stringify({
      event: "poll-premier",
      cron: cronLabel,
      rating: snapshot.rating,
      rankStatus: result.latest.rankStatus,
      updatedHistory: result.updatedHistory,
      backfilledCount: result.backfilledCount,
      delta: result.delta,
      historyCount: result.historyCount,
    })
  );
}

// ---------- Endpoint: /api/discord-app-icon ----------

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeGameName(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[™®©]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isValidSnowflake(val) {
  return /^\d{15,22}$/.test(String(val || ""));
}

function isValidDiscordIconHash(val) {
  return /^[a-zA-Z0-9_-]{8,128}$/.test(String(val || ""));
}

function buildDiscordAppIconUrl(appId, iconHash) {
  const ext = iconHash.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/app-icons/${encodeURIComponent(appId)}/${encodeURIComponent(iconHash)}.${ext}?size=128`;
}

function isValidDetectableCatalog(obj) {
  return Boolean(
    obj &&
    typeof obj === "object" &&
    obj.byId &&
    typeof obj.byId === "object" &&
    obj.byName &&
    typeof obj.byName === "object" &&
    Object.keys(obj.byId).length > 0
  );
}

async function fetchCompactedDetectableCatalog() {
  const res = await fetchWithTimeout(
    "https://discord.com/api/v10/applications/detectable",
    {
      headers: {
        Accept: "application/json",
        "User-Agent": DISCORD_USER_AGENT,
      },
    },
    DISCORD_DETECTABLE_TIMEOUT_MS
  );
  if (!res.ok) {
    throw new Error(`Discord detectable HTTP ${res.status}`);
  }
  const list = await res.json();
  if (!Array.isArray(list)) {
    throw new Error("Discord detectable payload was not an array");
  }

  const byId = Object.create(null);
  const byName = Object.create(null);

  // Pass 1: primary names take priority over aliases
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const id = String(entry.id || "").trim();
    const icon = String(entry.icon_hash || entry.icon || "").trim();
    if (!isValidSnowflake(id) || !isValidDiscordIconHash(icon)) continue;
    byId[id] = icon;
    const norm = normalizeGameName(entry.name);
    if (norm && !byName[norm]) {
      byName[norm] = id;
    }
  }

  // Pass 2: aliases only fill names not already claimed by a primary title
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const id = String(entry.id || "").trim();
    if (!byId[id] || !Array.isArray(entry.aliases)) continue;
    for (const alias of entry.aliases) {
      if (typeof alias !== "string") continue;
      const norm = normalizeGameName(alias);
      if (norm && !byName[norm]) {
        byName[norm] = id;
      }
    }
  }

  if (Object.keys(byId).length === 0) {
    throw new Error("Discord detectable catalog returned no valid icons");
  }

  return { updatedAt: Date.now(), byId, byName };
}

async function loadDiscordDetectableIcons(env) {
  const now = Date.now();
  if (discordDetectableMem && now - discordDetectableMemAt < DISCORD_DETECTABLE_MEM_TTL_MS) {
    return discordDetectableMem;
  }
  if (discordDetectableInFlight) {
    return discordDetectableInFlight;
  }

  discordDetectableInFlight = (async () => {
    let staleCatalog = discordDetectableMem;

    if (env?.PREMIER_KV) {
      try {
        const kvVal = await env.PREMIER_KV.get(DISCORD_DETECTABLE_KV_KEY, { type: "json" });
        if (isValidDetectableCatalog(kvVal)) {
          staleCatalog = kvVal;
          const updatedAt = Number(kvVal.updatedAt) || 0;
          if (Date.now() - updatedAt < DISCORD_DETECTABLE_KV_TTL_MS) {
            discordDetectableMem = kvVal;
            discordDetectableMemAt = Date.now();
            return kvVal;
          }
        }
      } catch (err) {
        console.warn("discord detectable KV read failed:", err?.message || err);
      }
    }

    if (Date.now() - discordDetectableLastFailAt < DISCORD_DETECTABLE_FAIL_COOLDOWN_MS) {
      return staleCatalog || null;
    }

    try {
      const fresh = await fetchCompactedDetectableCatalog();
      discordDetectableMem = fresh;
      discordDetectableMemAt = Date.now();
      discordDetectableLastFailAt = 0;

      if (env?.PREMIER_KV) {
        try {
          await env.PREMIER_KV.put(DISCORD_DETECTABLE_KV_KEY, JSON.stringify(fresh));
        } catch (err) {
          console.warn("discord detectable KV write failed:", err?.message || err);
        }
      }
      return fresh;
    } catch (err) {
      discordDetectableLastFailAt = Date.now();
      console.warn("discord detectable fetch failed:", err?.message || err);
      return staleCatalog || null;
    }
  })();

  try {
    return await discordDetectableInFlight;
  } finally {
    discordDetectableInFlight = null;
  }
}

async function handleDiscordAppIcon(request, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const url = new URL(request.url);
  const rawId = (url.searchParams.get("id") || "").trim();
  const appId = isValidSnowflake(rawId) ? rawId : "";
  const rawName = (url.searchParams.get("name") || "").trim().slice(0, 100);
  const normName = normalizeGameName(rawName);

  if (!appId && !normName) {
    return jsonResponse({ error: "Missing valid id or name parameter" }, 400);
  }

  // Canonical cache key avoids query-string cache busting
  const cacheUrl = new URL(url.origin + "/api/discord-app-icon");
  if (appId) cacheUrl.searchParams.set("id", appId);
  if (normName) cacheUrl.searchParams.set("name", normName);
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  let edgeCache = null;
  try {
    edgeCache = typeof caches !== "undefined" ? caches.default : null;
    if (edgeCache) {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        return request.method === "HEAD"
          ? new Response(null, { status: hit.status, headers: hit.headers })
          : hit;
      }
    }
  } catch (_) {}

  const writeEdgeCache = (res) => {
    if (!edgeCache || request.method !== "GET") return;
    try {
      const p = edgeCache.put(cacheKey, res.clone());
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
    } catch (_) {}
  };

  const makeRedirect = (targetId, targetIcon, source) => {
    const cdnUrl = buildDiscordAppIconUrl(targetId, targetIcon);
    const res = new Response(null, {
      status: 302,
      headers: {
        Location: cdnUrl,
        "Cache-Control": `public, max-age=${DISCORD_ICON_REDIRECT_TTL_SEC}`,
        "Access-Control-Allow-Origin": "*",
        "X-Icon-Source": source,
      },
    });
    writeEdgeCache(res);
    return res;
  };

  let hadUpstreamError = false;

  // Tier 1: Direct unauthenticated /rpc lookup when application_id is known
  if (appId) {
    try {
      const rpcRes = await fetchWithTimeout(
        `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/rpc`,
        {
          headers: {
            Accept: "application/json",
            "User-Agent": DISCORD_USER_AGENT,
          },
        },
        DISCORD_API_TIMEOUT_MS
      );
      if (rpcRes.ok) {
        const rpcData = await rpcRes.json();
        const rpcIcon = String(rpcData?.icon_hash || rpcData?.icon || "").trim();
        if (isValidDiscordIconHash(rpcIcon)) {
          return makeRedirect(appId, rpcIcon, "rpc");
        }
      } else if (rpcRes.status === 429 || rpcRes.status >= 500) {
        hadUpstreamError = true;
      }
    } catch (_) {
      hadUpstreamError = true;
    }
  }

  // Tier 2: Compacted Discord detectable catalog (KV-cached 7d)
  try {
    const catalog = await loadDiscordDetectableIcons(env);
    if (catalog) {
      if (appId && hasOwn(catalog.byId, appId) && isValidDiscordIconHash(catalog.byId[appId])) {
        return makeRedirect(appId, catalog.byId[appId], "detectable-id");
      }
      if (normName && hasOwn(catalog.byName, normName)) {
        const matchedId = catalog.byName[normName];
        if (isValidSnowflake(matchedId) && hasOwn(catalog.byId, matchedId)) {
          const matchedIcon = catalog.byId[matchedId];
          if (isValidDiscordIconHash(matchedIcon)) {
            return makeRedirect(matchedId, matchedIcon, "detectable-name");
          }
        }
      }
    } else if (
      discordDetectableLastFailAt &&
      Date.now() - discordDetectableLastFailAt < DISCORD_DETECTABLE_FAIL_COOLDOWN_MS
    ) {
      hadUpstreamError = true;
    }
  } catch (_) {
    hadUpstreamError = true;
  }

  const missTtl = hadUpstreamError ? DISCORD_ICON_ERR_TTL_SEC : DISCORD_ICON_MISS_TTL_SEC;
  const missHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": `public, max-age=${missTtl}`,
    "Access-Control-Allow-Origin": "*",
  };
  const missRes = new Response(
    request.method === "HEAD" ? null : JSON.stringify({ error: "Icon not found" }),
    { status: 404, headers: missHeaders }
  );
  writeEdgeCache(missRes);
  return missRes;
}

// ---------- Worker Entrypoint ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const apiPath = url.pathname;

    if (apiPath === "/api/faceit") return handleFaceit(request, env);
    if (apiPath === "/api/github-sync") return handleGithubSync(request, env);
    if (apiPath === "/api/premier-history") return handlePremierHistory(request, env);
    if (apiPath === "/api/premier-refresh") return handlePremierRefresh(request, env);
    if (apiPath === "/api/discord-app-icon") return handleDiscordAppIcon(request, env, ctx);

    if (apiPath.startsWith("/api/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runPollPremier(env, controller?.cron).catch((err) => {
        console.error("poll-premier failed:", err.message);
        throw err;
      })
    );
  },
};