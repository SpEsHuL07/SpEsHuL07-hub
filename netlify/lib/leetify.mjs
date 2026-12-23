import { getEnv } from "./env.mjs";

const LEETIFY_BASE = "https://api-public.cs-prod.leetify.com";
const REQUEST_TIMEOUT_MS = 10000;

const NON_PREMIER_MAPS = new Set([
  "de_cache", "de_office", "cs_office", "de_italy", "cs_italy", "de_edin",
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

function toNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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

function extractPremierRating(profile) {
  const candidates = [
    profile?.ranks?.premier,
    profile?.ranks?.cs2_premier,
    profile?.premier_rating,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return Math.round(val);
    }
    if (typeof val === "object" && val !== null) {
      const nested = val.rating ?? val.elo ?? val.value;
      if (typeof nested === "number" && Number.isFinite(nested) && nested > 0) {
        return Math.round(nested);
      }
    }
  }
  return null;
}

function parseMatchDetails(m, steam64Id) {
  const rawMap = String(m?.map_name ?? m?.mapName ?? m?.map ?? "");
  const mapLower = rawMap.toLowerCase();
  const rawSource = String(m?.data_source ?? m?.dataSource ?? m?.matchmaking_type ?? m?.match_type ?? "").toLowerCase();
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

  let outcome = null;
  const rawOutcome = String(m?.outcome ?? m?.result ?? myStats?.outcome ?? "").toLowerCase();
  if (rawOutcome.startsWith("w") || m?.win === true) outcome = "w";
  else if (rawOutcome.startsWith("l") || m?.win === false) outcome = "l";
  else if (rawOutcome.startsWith("t") || rawOutcome.startsWith("d")) outcome = "t";
  else if (typeof myScore === "number" && typeof enemyScore === "number") {
    if (myScore > enemyScore) outcome = "w";
    else if (myScore < enemyScore) outcome = "l";
    else outcome = "t";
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

  // Ordered identically to faceit.js so Wingman/Comp never leak into Premier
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
    (matchRank !== null && matchRank >= 1 && matchRank <= 18) ||
    NON_PREMIER_MAPS.has(mapLower)
  ) {
    mode = "comp";
  } else if (
    rawSource.includes("premier") ||
    rawGameMode.includes("premier") ||
    rankType === 11 ||
    rating !== null ||
    rawSource === "matchmaking"
  ) {
    mode = "premier";
  }

  const id = m?.id ?? m?.game_id ?? m?.gameId ?? null;
  const finishedAt = toIsoTimestamp(m?.finished_at ?? m?.finishedAt ?? m?.created_at);
  const score =
    typeof myScore === "number" && typeof enemyScore === "number"
      ? `${myScore} : ${enemyScore}`
      : normalizeScoreString(m?.score);

  return {
    mode,
    matchId: id ? String(id) : null,
    map: rawMap || null,
    finishedAt,
    outcome,
    score,
  };
}

function extractLatestPremierMatch(rawMatches, steam64Id) {
  const list = Array.isArray(rawMatches)
    ? rawMatches
    : Array.isArray(rawMatches?.matches)
    ? rawMatches.matches
    : [];
  if (list.length === 0) return null;

  const parsed = list
    .map((m) => parseMatchDetails(m, steam64Id))
    .filter((p) => p.mode === "premier")
    .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0));

  if (parsed.length === 0) return null;
  const { matchId, map, finishedAt, outcome, score } = parsed[0];
  return { matchId, map, finishedAt, outcome, score };
}

async function leetifyFetch(path, apiKey) {
  const headers = { Accept: "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers._leetify_key = apiKey;
  }

  const res = await fetch(`${LEETIFY_BASE}${path}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(
      `Leetify ${path} returned HTTP ${res.status}: ${bodyText.slice(0, 200)}`
    );
  }
  return res.json();
}

/**
 * Fetches current CS2 Premier rating and latest Premier match metadata from Leetify API v3.
 * Requires STEAM_ID_64 and LEETIFY_API_KEY in Netlify environment variables.
 */
export async function fetchPremierSnapshot() {
  const steamId = getEnv("STEAM_ID_64");
  const apiKey = getEnv("LEETIFY_API_KEY");

  if (!steamId) {
    throw new Error("Missing required environment variable: STEAM_ID_64");
  }
  if (!apiKey) {
    throw new Error("Missing required environment variable: LEETIFY_API_KEY");
  }

  const profile = await leetifyFetch(
    `/v3/profile?steam64_id=${encodeURIComponent(steamId)}`,
    apiKey
  );

  const rating = extractPremierRating(profile);

  let latestMatch = null;
  try {
    const matches = await leetifyFetch(
      `/v3/profile/matches?steam64_id=${encodeURIComponent(steamId)}`,
      apiKey
    );
    latestMatch = extractLatestPremierMatch(matches, steamId);
  } catch (err) {
    console.warn("Non-fatal error fetching /v3/profile/matches:", err.message);
  }

  if (!latestMatch && Array.isArray(profile?.recent_matches)) {
    latestMatch = extractLatestPremierMatch(profile.recent_matches, steamId);
  }

  return {
    rating,
    latestMatch,
    polledAt: new Date().toISOString(),
  };
}
