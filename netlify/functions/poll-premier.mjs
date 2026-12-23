import { fetchPremierSnapshot } from "../lib/leetify.mjs";
import { recordPremierSnapshot } from "../lib/premier-store.mjs";

/**
 * Netlify Scheduled Function — polls Leetify every 15 minutes (UTC)
 * and persists CS2 Premier rating changes to Netlify Blobs.
 */
export default async (req) => {
  try {
    const body = await req.json().catch(() => ({}));
    const nextRun = body?.next_run ?? "unknown";

    const snapshot = await fetchPremierSnapshot();
    const result = await recordPremierSnapshot(snapshot);

    console.log(
      JSON.stringify({
        event: "poll-premier",
        rating: snapshot.rating,
        rankStatus: result.latest.rankStatus,
        updatedHistory: result.updatedHistory,
        delta: result.delta,
        historyCount: result.historyCount,
        nextRun,
      })
    );
  } catch (err) {
    console.error("poll-premier failed:", err.message);
    throw err;
  }
};

export const config = {
  schedule: "*/15 * * * *",
};
