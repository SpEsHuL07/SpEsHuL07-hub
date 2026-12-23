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

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeLeetifyMatch(m, steam64Id) {
  const rawMap = String(m.map_name || m.map || "unknown");
  const mapLower = rawMap.toLowerCase();
  const rawSource = String(m.data_source || m.matchmaking_type || "").toLowerCase();
  const rawGameMode = String(m.game_mode || m.gameMode || "").toLowerCase();
  const statsArr = Array.isArray(m.stats) ? m.stats : [];
  const myStats =
    statsArr.find((p) => p && String(p.steam64_id) === String(steam64Id)) ||
    (!Array.isArray(m.stats) && m.stats ? m.stats : m);
  const myTeamNum = myStats?.initial_team_number ?? myStats?.team_number ?? null;

  let myScore = null;
  let enemyScore = null;
  if (Array.isArray(m.team_scores) && m.team_scores.length >= 2) {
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
  } else if (Array.isArray(m.scores) && m.scores.length >= 2) {
    myScore = toNum(m.scores[0]);
    enemyScore = toNum(m.scores[1]);
  }

  let outcome = "T";
  const rawOutcome = String(m.outcome || m.result || myStats?.outcome || "").toLowerCase();
  if (rawOutcome.startsWith("w") || m.win === true) outcome = "W";
  else if (rawOutcome.startsWith("l") || m.win === false) outcome = "L";
  else if (typeof myScore === "number" && typeof enemyScore === "number") {
    if (myScore > enemyScore) outcome = "W";
    else if (myScore < enemyScore) outcome = "L";
  }

  const rankType = myStats?.rank_type ?? m.rank_type ?? null;
  const matchRank = toNum(
    myStats?.rank ?? m.rank ?? m.rank_after ?? m.skill_level ?? myStats?.skill_level
  );
  const rating = matchRank !== null && matchRank >= 1000 ? matchRank : null;
  const players = statsArr.length;
  const maxRoundScore =
    typeof myScore === "number" && typeof enemyScore === "number"
      ? Math.max(myScore, enemyScore)
      : 0;
  const canBeWingman = maxRoundScore <= 9;

  // Ordered to prevent Competitive / Wingman matches from leaking into Premier
  let mode = "unknown";
  if (rawSource.includes("faceit") || rawGameMode.includes("faceit")) {
    mode = "faceit";
  } else if (
    rawSource.includes("wingman") ||
    rawGameMode.includes("wingman") ||
    rankType === 7 ||
    m.is_wingman === true ||
    m.team_size === 2 ||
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

  const kills = pickNum(myStats, ["total_kills", "kills"]);
  const deaths = pickNum(myStats, ["total_deaths", "deaths"]);

  return {
    id: m.id || m.game_id || null,
    map: rawMap,
    source: rawSource || "unknown",
    mode,
    outcome,
    score:
      typeof myScore === "number" && typeof enemyScore === "number"
        ? `${myScore} : ${enemyScore}`
        : normalizeScoreString(m.score),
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
    // Premier deltas now come solely from /api/premier-history (Netlify Blobs)
    ratingDelta: null,
    leetifyRating: myStats?.leetify_rating ?? m.leetify_rating ?? null,
    hasBannedPlayer: Boolean(m.has_banned_player),
    finishedAt: toIsoTimestamp(m.finished_at || m.created_at),
    dbg: `src=${rawSource || "-"} rank_type=${rankType} rank=${matchRank} players=${players}`
  };
}

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=120"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  const FACEIT_API_KEY = (process.env.FACEIT_API_KEY || "").trim();
  const FACEIT_NICKNAME = (process.env.FACEIT_NICKNAME || "SpEsHuL07").trim();
  const STEAM_ID_64 = (process.env.STEAM_ID_64 || "76561199036391901").trim();
  const LEETIFY_API_KEY = (process.env.LEETIFY_API_KEY || "").trim();
  const ENV_PREMIER_RATING = (process.env.PREMIER_RATING || "").trim() || null;

  const responsePayload = {
    level: null,
    elo: null,
    profileUrl: `https://www.faceit.com/en/players/${encodeURIComponent(FACEIT_NICKNAME || "SpEsHuL07")}`,
    premierRating: ENV_PREMIER_RATING,
    leetify: null,
    faceitMatches: [],
    warnings: [],
    error: null
  };

  // 1. Fetch FACEIT CS2 ELO, Level & Per-Match History/Stats/ELO
  const fetchFaceit = async () => {
    if (!FACEIT_API_KEY || FACEIT_API_KEY.startsWith("your_")) {
      responsePayload.warnings.push("FACEIT_API_KEY not set");
      return;
    }

    const authHeaders = {
      Authorization: `Bearer ${FACEIT_API_KEY}`,
      Accept: "application/json"
    };

    let playerData = null;

    if (FACEIT_NICKNAME && !FACEIT_NICKNAME.startsWith("your_")) {
      const nickRes = await fetchWithTimeout(
        `https://open.faceit.com/data/v4/players?nickname=${encodeURIComponent(FACEIT_NICKNAME)}&game=cs2`,
        { headers: authHeaders }
      );
      if (nickRes.ok) {
        playerData = await nickRes.json();
      }
    }

    if (!playerData && STEAM_ID_64) {
      const steamRes = await fetchWithTimeout(
        `https://open.faceit.com/data/v4/players?game=cs2&game_player_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: authHeaders }
      );
      if (!steamRes.ok) {
        throw new Error(`FACEIT API ${steamRes.status}`);
      }
      playerData = await steamRes.json();
    }

    if (!playerData) {
      throw new Error("FACEIT player not found");
    }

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
      fetchWithTimeout(`https://open.faceit.com/data/v4/players/${pid}/history?game=cs2&limit=15`, {
        headers: authHeaders
      }),
      fetchWithTimeout(`https://open.faceit.com/data/v4/players/${pid}/games/cs2/stats?limit=15`, {
        headers: authHeaders
      }),
      fetchWithTimeout(`https://api.faceit.com/stats/v1/stats/time/users/${pid}/games/cs2?size=15`, {
        headers: { Accept: "application/json" }
      })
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
        finishedAt: null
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

    // Source A: Data API v4 /history (player-perspective score & outcome)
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
          finishedAt: toIsoTimestamp(item.finished_at)
        });
      }
    }

    // Source B: Data API v4 /games/cs2/stats (authoritative K/D/map)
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
          finishedAt: toIsoTimestamp(s["Match Finished At"])
        });
      }
    }

    // Source C: FACEIT stats v1 (best-effort per-match historical ELO)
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
              finishedAt: toIsoTimestamp(row?.updated_at || row?.created_at || row?.date)
            });
          }
        }
      } catch {
        // Non-fatal if stats v1 format changes or is blocked
      }
    }

    const faceitMatches = Array.from(mergedById.values())
      .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0))
      .slice(0, 15);

    if (faceitMatches.length > 0 && faceitMatches[0].elo === null && responsePayload.elo !== null) {
      faceitMatches[0].elo = responsePayload.elo;
    }

    faceitMatches.forEach((m, i) => {
      const prev = faceitMatches[i + 1];
      m.eloDelta =
        prev && m.elo !== null && prev.elo !== null ? m.elo - prev.elo : null;
    });

    responsePayload.faceitMatches = faceitMatches;
  };

  // 2. Fetch Leetify Public CS API v3 Profile & Matches
  const fetchLeetify = async () => {
    const leetifyHeaders = { Accept: "application/json" };
    if (LEETIFY_API_KEY && !LEETIFY_API_KEY.startsWith("your_")) {
      leetifyHeaders.Authorization = `Bearer ${LEETIFY_API_KEY}`;
      leetifyHeaders._leetify_key = LEETIFY_API_KEY;
    }

    const [profRes, matchRes] = await Promise.all([
      fetchWithTimeout(
        `https://api-public.cs-prod.leetify.com/v3/profile?steam64_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: leetifyHeaders }
      ),
      fetchWithTimeout(
        `https://api-public.cs-prod.leetify.com/v3/profile/matches?steam64_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: leetifyHeaders }
      )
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
    const rawSlice = allRawMatches.slice(0, 30);

    const normalizedMatches = rawSlice
      .map((m) => normalizeLeetifyMatch(m, STEAM_ID_64))
      .sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0));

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
      recentMatches: normalizedMatches
    };
  };

  const [faceitSettled, leetifySettled] = await Promise.allSettled([
    fetchFaceit(),
    fetchLeetify()
  ]);

  if (faceitSettled.status === "rejected") {
    responsePayload.warnings.push(faceitSettled.reason?.message || "FACEIT fetch failed");
  }
  if (leetifySettled.status === "rejected") {
    responsePayload.warnings.push(leetifySettled.reason?.message || "Leetify fetch failed");
  }

  // Enrich recentMatches fallback if Leetify didn't include FACEIT matches
  const faceitAsRecent = responsePayload.faceitMatches.map((fm) => ({
    id: null,
    map: fm.map || "de_mirage",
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
    finishedAt: fm.finishedAt
  }));

  if (responsePayload.leetify) {
    const hasLeetifyFaceit = responsePayload.leetify.recentMatches.some(
      (m) => m.mode === "faceit"
    );
    if (!hasLeetifyFaceit && faceitAsRecent.length > 0) {
      responsePayload.leetify.recentMatches = [
        ...responsePayload.leetify.recentMatches,
        ...faceitAsRecent
      ].sort((a, b) => (Date.parse(b.finishedAt) || 0) - (Date.parse(a.finishedAt) || 0));
    }
  } else if (faceitAsRecent.length > 0) {
    responsePayload.leetify = {
      name: FACEIT_NICKNAME || "SpEsHuL07",
      winrate: null,
      totalMatches: null,
      ranks: {},
      rating: {},
      recentMatches: faceitAsRecent
    };
  }

  if (
    responsePayload.level === null &&
    responsePayload.elo === null &&
    !responsePayload.leetify &&
    responsePayload.warnings.length > 0
  ) {
    responsePayload.error = responsePayload.warnings.join(" | ");
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify(responsePayload)
  };
}
