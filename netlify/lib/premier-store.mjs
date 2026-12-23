import { getStore } from "@netlify/blobs";

const STORE_NAME = "cs2-premier-history";
const LATEST_KEY = "latest";
const HISTORY_KEY = "history";
const MAX_HISTORY_ENTRIES = 500;

export function getPremierStore() {
  return getStore({
    name: STORE_NAME,
    consistency: "strong",
  });
}

export async function readPremierData() {
  const store = getPremierStore();
  const [latest, history] = await Promise.all([
    store.get(LATEST_KEY, { type: "json", consistency: "strong" }),
    store.get(HISTORY_KEY, { type: "json", consistency: "strong" }),
  ]);

  return {
    latest: latest ?? null,
    history: Array.isArray(history) ? history : [],
  };
}

/**
 * Records a freshly polled snapshot into Netlify Blobs.
 * Appends a new history point only when:
 *   1. history is empty (baseline, delta = null), OR
 *   2. rating changed compared to the last recorded history entry.
 * Prevents attributing a new rating delta to an already-recorded match ID,
 * and backfills match metadata if Leetify updates rating before indexing the match.
 * Always updates `latest.lastPolledAt` so the UI knows the poller is alive.
 */
export async function recordPremierSnapshot(snapshot) {
  const store = getPremierStore();
  const { latest: prevLatest, history: prevHistory } = await readPremierData();
  const nowIso = snapshot.polledAt ?? new Date().toISOString();

  if (typeof snapshot.rating !== "number" || !Number.isFinite(snapshot.rating)) {
    const nextLatest = {
      ...(prevLatest ?? {}),
      currentRating: prevLatest?.currentRating ?? null,
      rankStatus: "unranked_or_expired",
      lastPolledAt: nowIso,
    };
    await store.setJSON(LATEST_KEY, nextLatest);
    return { updatedHistory: false, delta: null, latest: nextLatest, historyCount: prevHistory.length };
  }

  const rating = Math.round(snapshot.rating);
  const lastPoint = prevHistory.length > 0 ? prevHistory[prevHistory.length - 1] : null;
  const rawMatch = snapshot.latestMatch ?? null;
  const isAlreadyAttributed =
    Boolean(rawMatch?.matchId) &&
    prevHistory.some((p) => p?.matchId && String(p.matchId) === String(rawMatch.matchId));
  const matchMeta = isAlreadyAttributed ? null : rawMatch;

  let updatedHistory = false;
  let delta = null;
  let nextHistory = prevHistory;

  if (!lastPoint || lastPoint.rating !== rating) {
    delta = lastPoint ? rating - lastPoint.rating : null;
    const entry = {
      ts: nowIso,
      rating,
      delta,
      matchId: matchMeta?.matchId ?? null,
      map: matchMeta?.map ?? null,
      score: matchMeta?.score ?? null,
      outcome: matchMeta?.outcome ?? null,
      matchFinishedAt: matchMeta?.finishedAt ?? null,
      source: lastPoint ? "leetify_poll" : "baseline",
    };

    nextHistory = [...prevHistory, entry];
    if (nextHistory.length > MAX_HISTORY_ENTRIES) {
      nextHistory = nextHistory.slice(nextHistory.length - MAX_HISTORY_ENTRIES);
    }
    await store.setJSON(HISTORY_KEY, nextHistory);
    updatedHistory = true;
  } else if (
    lastPoint &&
    lastPoint.source !== "baseline" &&
    !lastPoint.matchId &&
    matchMeta?.matchId
  ) {
    const patchedLast = {
      ...lastPoint,
      matchId: matchMeta.matchId,
      map: matchMeta.map ?? lastPoint.map ?? null,
      score: matchMeta.score ?? lastPoint.score ?? null,
      outcome: matchMeta.outcome ?? lastPoint.outcome ?? null,
      matchFinishedAt: matchMeta.finishedAt ?? lastPoint.matchFinishedAt ?? null,
    };
    nextHistory = [...prevHistory.slice(0, -1), patchedLast];
    await store.setJSON(HISTORY_KEY, nextHistory);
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

  await store.setJSON(LATEST_KEY, nextLatest);
  return {
    updatedHistory,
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
  if (!baseline) {
    baseline = history[0];
  }
  return currentRating - baseline.rating;
}

export function buildPublicPayload(data, limit = 100) {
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
