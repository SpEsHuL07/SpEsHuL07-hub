const NON_PREMIER_MAPS = new Set([
  "de_office", "de_italy", "de_edin", "de_basalt",
  "de_thera", "de_mills", "de_cobblestone", "de_canals", "de_agency",
  "de_zoo", "de_abbey", "de_biome", "de_subzero", "de_austria",
  "de_shipped", "de_insertion2", "de_breach", "de_tuscan", "de_grail", "de_jura"
]);

const WINGMAN_ONLY_MAPS = new Set([
  "de_lake", "de_shortdust", "de_shortnuke", "de_guard", "de_elysion",
  "de_calavera", "de_pitstop", "de_prime", "de_memento", "de_assembly",
  "de_palais", "de_whistle", "de_brewery", "de_dogtown"
]);

function normalizeLeetifyMatch(m, steam64Id) {
  const rawMap = String(m.map_name || m.map || "unknown");
  const mapLower = rawMap.toLowerCase();
  const rawSource = String(m.data_source || m.matchmaking_type || m.game_mode || "matchmaking").toLowerCase();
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
    myScore = m.scores[0];
    enemyScore = m.scores[1];
  }

  let outcome = "T";
  const rawOutcome = String(m.outcome || m.result || myStats?.outcome || "").toLowerCase();
  if (rawOutcome.startsWith("w") || m.win === true) outcome = "W";
  else if (rawOutcome.startsWith("l") || m.win === false) outcome = "L";
  else if (typeof myScore === "number" && typeof enemyScore === "number") {
    if (myScore > enemyScore) outcome = "W";
    else if (myScore < enemyScore) outcome = "L";
  }

  const rawGameMode = String(m.game_mode || m.gameMode || "").toLowerCase();
  const rankType = m.rank_type ?? myStats?.rank_type ?? null;
  const matchRank = m.rank_after ?? m.skill_level ?? myStats?.rank ?? myStats?.skill_level ?? null;
  const maxRoundScore =
    typeof myScore === "number" && typeof enemyScore === "number"
      ? Math.max(myScore, enemyScore)
      : 0;
  const canBeWingman = maxRoundScore <= 9;

  let mode = "premier";
  if (rawSource.includes("faceit") || rawGameMode.includes("faceit")) {
    mode = "faceit";
  } else if (
    canBeWingman &&
    (rawSource.includes("wingman") ||
      rawGameMode.includes("wingman") ||
      rankType === 7 ||
      m.is_wingman === true ||
      m.team_size === 2 ||
      WINGMAN_ONLY_MAPS.has(mapLower))
  ) {
    mode = "wingman";
  } else if (
    rawSource.includes("premier") ||
    rawGameMode.includes("premier") ||
    rankType === 11 ||
    (typeof matchRank === "number" && matchRank >= 1000)
  ) {
    mode = "premier";
  } else if (
    rawSource.includes("comp") ||
    rawGameMode.includes("comp") ||
    rankType === 12 ||
    (typeof matchRank === "number" && matchRank >= 1 && matchRank <= 18) ||
    NON_PREMIER_MAPS.has(mapLower)
  ) {
    mode = "comp";
  }

  return {
    id: m.id || m.game_id || null,
    map: rawMap,
    source: rawSource,
    mode,
    outcome,
    score:
      typeof myScore === "number" && typeof enemyScore === "number"
        ? `${myScore} : ${enemyScore}`
        : m.score || null,
    kills: myStats?.total_kills ?? myStats?.kills ?? null,
    deaths: myStats?.total_deaths ?? myStats?.deaths ?? null,
    leetifyRating: myStats?.leetify_rating ?? m.leetify_rating ?? null,
    hasBannedPlayer: Boolean(m.has_banned_player),
    finishedAt: m.finished_at || m.created_at || null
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
    warnings: [],
    error: null
  };

  let faceitHistoryMatches = [];

  // 1. Fetch FACEIT CS2 ELO, Level & Recent History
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
      const nickRes = await fetch(
        `https://open.faceit.com/data/v4/players?nickname=${encodeURIComponent(FACEIT_NICKNAME)}&game=cs2`,
        { headers: authHeaders }
      );
      if (nickRes.ok) {
        playerData = await nickRes.json();
      }
    }

    if (!playerData && STEAM_ID_64) {
      const steamRes = await fetch(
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
    responsePayload.elo = cs2.faceit_elo ?? null;
    if (playerData.faceit_url) {
      responsePayload.profileUrl = playerData.faceit_url.replace("{lang}", "en");
    } else if (playerData.nickname) {
      responsePayload.profileUrl = `https://www.faceit.com/en/players/${encodeURIComponent(playerData.nickname)}`;
    }

    if (playerData.player_id) {
      try {
        const histRes = await fetch(
          `https://open.faceit.com/data/v4/players/${encodeURIComponent(playerData.player_id)}/history?game=cs2&limit=10`,
          { headers: authHeaders }
        );
        if (histRes.ok) {
          const histData = await histRes.json();
          faceitHistoryMatches = (histData.items || []).map((item) => {
            const winnerFaction = item.results?.winner;
            const inFaction1 = (item.teams?.faction1?.players || []).some(
              (p) => p.player_id === playerData.player_id
            );
            const playerFaction = inFaction1 ? "faction1" : "faction2";
            const s1 = item.results?.score?.faction1;
            const s2 = item.results?.score?.faction2;
            const myScore = inFaction1 ? s1 : s2;
            const oppScore = inFaction1 ? s2 : s1;
            return {
              id: null,
              map: item.voting?.map?.pick?.[0] || "de_mirage",
              source: "faceit",
              mode: "faceit",
              outcome: winnerFaction ? (winnerFaction === playerFaction ? "W" : "L") : "T",
              score: myScore !== undefined && oppScore !== undefined ? `${myScore} : ${oppScore}` : null,
              kills: null,
              deaths: null,
              leetifyRating: null,
              hasBannedPlayer: false,
              finishedAt: item.finished_at ? new Date(item.finished_at * 1000).toISOString() : null
            };
          });
        }
      } catch {
        // Non-fatal
      }
    }
  };

  // 2. Fetch Leetify Public CS API v3 Profile & Matches
  const fetchLeetify = async () => {
    const leetifyHeaders = { Accept: "application/json" };
    if (LEETIFY_API_KEY && !LEETIFY_API_KEY.startsWith("your_")) {
      leetifyHeaders.Authorization = `Bearer ${LEETIFY_API_KEY}`;
      leetifyHeaders._leetify_key = LEETIFY_API_KEY;
    }

    const [profRes, matchRes] = await Promise.all([
      fetch(
        `https://api-public.cs-prod.leetify.com/v3/profile?steam64_id=${encodeURIComponent(STEAM_ID_64)}`,
        { headers: leetifyHeaders }
      ),
      fetch(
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
    const rawMatches = Array.isArray(mData)
      ? mData
      : Array.isArray(mData.matches)
      ? mData.matches
      : pData.recent_matches || [];

    const normalizedMatches = rawMatches
      .slice(0, 20)
      .map((m) => normalizeLeetifyMatch(m, STEAM_ID_64));

    const livePremier = pData?.ranks?.premier ?? pData?.ranks?.premier_rank ?? null;
    if (livePremier !== null && livePremier !== undefined) {
      responsePayload.premierRating = livePremier;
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

  if (responsePayload.leetify) {
    const hasLeetifyFaceit = responsePayload.leetify.recentMatches.some((m) => m.mode === "faceit");
    if (!hasLeetifyFaceit && faceitHistoryMatches.length > 0) {
      responsePayload.leetify.recentMatches = [
        ...responsePayload.leetify.recentMatches,
        ...faceitHistoryMatches
      ].sort((a, b) => {
        const ta = a.finishedAt ? Date.parse(a.finishedAt) : 0;
        const tb = b.finishedAt ? Date.parse(b.finishedAt) : 0;
        return tb - ta;
      });
    }
  } else if (faceitHistoryMatches.length > 0) {
    responsePayload.leetify = {
      name: FACEIT_NICKNAME || "SpEsHuL07",
      winrate: null,
      totalMatches: null,
      ranks: {},
      rating: {},
      recentMatches: faceitHistoryMatches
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
