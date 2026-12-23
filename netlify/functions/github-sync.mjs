import { timingSafeEqual } from "node:crypto";
import { getEnv } from "../lib/env.mjs";

const DEFAULT_OWNER = "speshul07";
const DEFAULT_REPO = "speshul07-hub";
const DEFAULT_BRANCH = "main";
const DEFAULT_PATH = "hub-data.json";
const COMMIT_MESSAGE = "chore(hub): update hub-data.json via Admin Panel";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function safeEquals(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function getRepoDefaults() {
  return {
    owner: getEnv("GITHUB_OWNER") || DEFAULT_OWNER,
    repo: getEnv("GITHUB_REPO") || DEFAULT_REPO,
    branch: getEnv("GITHUB_BRANCH") || DEFAULT_BRANCH,
    path: getEnv("GITHUB_PATH") || DEFAULT_PATH,
  };
}

function isValidGhName(val) {
  return typeof val === "string" && /^[A-Za-z0-9._-]+$/.test(val);
}

function sanitizeJsonPath(rawPath, fallback) {
  const candidate = String(rawPath || fallback || DEFAULT_PATH).trim().replace(/^\/+/, "");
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
    "User-Agent": "speshul07-hub-netlify",
    ...extra,
  };
}

export default async (req) => {
  const defaults = getRepoDefaults();
  const token = getEnv("GITHUB_TOKEN");
  const expectedPin = getEnv("ADMIN_PIN");

  // GET /api/github-sync -> returns ONLY non-secret autofill defaults & config flags
  if (req.method === "GET") {
    return jsonResponse({
      owner: defaults.owner,
      repo: defaults.repo,
      branch: defaults.branch,
      path: defaults.path,
      tokenConfigured: Boolean(token),
      pinConfigured: Boolean(expectedPin),
    });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  // All POST actions require ADMIN_PIN configured and matched server-side
  if (!expectedPin) {
    return jsonResponse(
      {
        error:
          "ADMIN_PIN is not configured in Netlify Environment variables. Add ADMIN_PIN alongside GITHUB_TOKEN to enable server-side GitHub sync.",
      },
      403
    );
  }

  const providedPin = (req.headers.get("x-admin-pin") ?? "").trim();
  if (!providedPin || !safeEquals(providedPin, expectedPin)) {
    return jsonResponse({ error: "Incorrect Admin PIN" }, 403);
  }

  let body;
  try {
    body = await req.json();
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
      { error: "GITHUB_TOKEN is not configured in Netlify Environment variables." },
      500
    );
  }

  const reqOwner = String(body?.owner || defaults.owner).trim();
  const reqRepo = String(body?.repo || defaults.repo).trim();
  const branch = String(body?.branch || defaults.branch).trim() || defaults.branch;
  const filePath = sanitizeJsonPath(body?.path, defaults.path);

  if (!isValidGhName(reqOwner) || !isValidGhName(reqRepo)) {
    return jsonResponse({ error: "Invalid GitHub owner or repository name." }, 400);
  }
  if (
    reqOwner.toLowerCase() !== defaults.owner.toLowerCase() ||
    reqRepo.toLowerCase() !== defaults.repo.toLowerCase()
  ) {
    return jsonResponse(
      {
        error: `Server token is scoped to ${defaults.owner}/${defaults.repo}. Update GITHUB_OWNER/GITHUB_REPO in Netlify if you want to target a different repo.`,
      },
      400
    );
  }
  if (!filePath) {
    return jsonResponse(
      { error: "JSON file path must be a safe relative .json path (e.g. hub-data.json)." },
      400
    );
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
        return jsonResponse(
          { error: errJson.message || `GitHub HTTP ${res.status}` },
          res.status
        );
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
      // 1. Lookup existing SHA if file already exists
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

      // 2. Commit updated JSON file via GitHub Contents API
      const jsonPretty = JSON.stringify(data, null, 2) + "\n";
      const commitPayload = {
        message: COMMIT_MESSAGE,
        content: Buffer.from(jsonPretty, "utf8").toString("base64"),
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
};

export const config = {
  path: "/api/github-sync",
};
