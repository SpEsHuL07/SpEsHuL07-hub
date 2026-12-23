import { readPremierData, buildPublicPayload } from "../lib/premier-store.mjs";

export default async (req) => {
  try {
    const url = new URL(req.url);
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : 100;

    const data = await readPremierData();
    const payload = buildPublicPayload(data, limit);

    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, stale-while-revalidate=120",
      },
    });
  } catch (err) {
    console.error("premier-history error:", err.message);
    return new Response(
      JSON.stringify({ error: "Failed to load Premier history" }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }
};

export const config = {
  method: "GET",
  path: "/api/premier-history",
};
