import { getEnv } from "../lib/env.mjs";
import { fetchPremierSnapshot } from "../lib/leetify.mjs";
import { recordPremierSnapshot, buildPublicPayload, readPremierData } from "../lib/premier-store.mjs";

/**
 * Protected on-demand poll endpoint: POST /api/premier-refresh
 * Header required: x-refresh-token: <ADMIN_REFRESH_TOKEN>
 */
export default async (req) => {
  const expectedToken = getEnv("ADMIN_REFRESH_TOKEN");
  const providedToken = req.headers.get("x-refresh-token") ?? "";

  if (!expectedToken || providedToken !== expectedToken) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  try {
    const snapshot = await fetchPremierSnapshot();
    const result = await recordPremierSnapshot(snapshot);
    const data = await readPremierData();
    const payload = buildPublicPayload(data, 100);

    return new Response(
      JSON.stringify({
        ok: true,
        updatedHistory: result.updatedHistory,
        delta: result.delta,
        ...payload,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  } catch (err) {
    console.error("premier-refresh error:", err.message);
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
};

export const config = {
  method: "POST",
  path: "/api/premier-refresh",
};
