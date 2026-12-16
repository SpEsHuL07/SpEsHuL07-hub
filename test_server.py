import datetime
import http.server
import json
import os
import socketserver
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

PORT = 8000


def load_dotenv():
    env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    if not os.path.exists(env_path):
        return
    with open(env_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


load_dotenv()

FACEIT_API_KEY = os.environ.get("FACEIT_API_KEY", "ba860347-1d14-41cd-9f78-dc443d75d378").strip()
FACEIT_NICKNAME = os.environ.get("FACEIT_NICKNAME", "SpEsHuL07").strip()
STEAM_ID_64 = os.environ.get("STEAM_ID_64", "76561199036391901").strip()
LEETIFY_API_KEY = os.environ.get("LEETIFY_API_KEY", "").strip()
ENV_PREMIER_RATING = os.environ.get("PREMIER_RATING", "").strip() or None

NON_PREMIER_MAPS = {
    "de_office", "de_italy", "de_edin", "de_basalt",
    "de_thera", "de_mills", "de_cobblestone", "de_canals", "de_agency",
    "de_zoo", "de_abbey", "de_biome", "de_subzero", "de_austria",
    "de_shipped", "de_insertion2", "de_breach", "de_tuscan", "de_grail", "de_jura",
}

WINGMAN_ONLY_MAPS = {
    "de_lake", "de_shortdust", "de_shortnuke", "de_guard", "de_elysion",
    "de_calavera", "de_pitstop", "de_prime", "de_memento", "de_assembly",
    "de_palais", "de_whistle", "de_brewery", "de_dogtown",
}


def http_get_json(url, headers=None):
    req_headers = {"Accept": "application/json", "User-Agent": "SpEsHuL07-Hub/1.0"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception:
        return 500, None


def normalize_leetify_match(m, steam64_id):
    raw_map = str(m.get("map_name") or m.get("map") or "unknown")
    map_lower = raw_map.lower()
    raw_source = str(m.get("data_source") or m.get("matchmaking_type") or m.get("game_mode") or "matchmaking").lower()

    stats_raw = m.get("stats")
    stats_arr = stats_raw if isinstance(stats_raw, list) else []
    my_stats = next(
        (p for p in stats_arr if isinstance(p, dict) and str(p.get("steam64_id")) == str(steam64_id)),
        stats_raw if (not isinstance(stats_raw, list) and isinstance(stats_raw, dict)) else m,
    )
    my_team_num = my_stats.get("initial_team_number") if my_stats.get("initial_team_number") is not None else my_stats.get("team_number")

    my_score = None
    enemy_score = None
    team_scores = m.get("team_scores")
    scores = m.get("scores")

    if isinstance(team_scores, list) and len(team_scores) >= 2:
        first, second = team_scores[0], team_scores[1]
        if isinstance(first, dict) and isinstance(first.get("score"), (int, float)):
            if my_team_num is not None:
                mine = next((t for t in team_scores if isinstance(t, dict) and t.get("team_number") == my_team_num), None)
                opp = next((t for t in team_scores if isinstance(t, dict) and t.get("team_number") != my_team_num), None)
                if mine and opp:
                    my_score = mine.get("score")
                    enemy_score = opp.get("score")
            if my_score is None:
                my_score = first.get("score")
                enemy_score = second.get("score") if isinstance(second, dict) else None
        elif isinstance(first, (int, float)) and isinstance(second, (int, float)):
            my_score, enemy_score = first, second
    elif isinstance(scores, list) and len(scores) >= 2:
        my_score, enemy_score = scores[0], scores[1]

    outcome = "T"
    raw_outcome = str(m.get("outcome") or m.get("result") or my_stats.get("outcome") or "").lower()
    if raw_outcome.startswith("w") or m.get("win") is True:
        outcome = "W"
    elif raw_outcome.startswith("l") or m.get("win") is False:
        outcome = "L"
    elif isinstance(my_score, (int, float)) and isinstance(enemy_score, (int, float)):
        if my_score > enemy_score:
            outcome = "W"
        elif my_score < enemy_score:
            outcome = "L"

    raw_game_mode = str(m.get("game_mode") or m.get("gameMode") or "").lower()
    rank_type = m.get("rank_type") if m.get("rank_type") is not None else my_stats.get("rank_type")
    match_rank = next(
        (v for v in (m.get("rank_after"), m.get("skill_level"), my_stats.get("rank"), my_stats.get("skill_level")) if v is not None),
        None,
    )
    max_round_score = max(my_score, enemy_score) if isinstance(my_score, (int, float)) and isinstance(enemy_score, (int, float)) else 0
    can_be_wingman = max_round_score <= 9

    mode = "premier"
    if "faceit" in raw_source or "faceit" in raw_game_mode:
        mode = "faceit"
    elif can_be_wingman and (
        "wingman" in raw_source
        or "wingman" in raw_game_mode
        or rank_type == 7
        or m.get("is_wingman") is True
        or m.get("team_size") == 2
        or map_lower in WINGMAN_ONLY_MAPS
    ):
        mode = "wingman"
    elif (
        "premier" in raw_source
        or "premier" in raw_game_mode
        or rank_type == 11
        or (isinstance(match_rank, (int, float)) and match_rank >= 1000)
    ):
        mode = "premier"
    elif (
        "comp" in raw_source
        or "comp" in raw_game_mode
        or rank_type == 12
        or (isinstance(match_rank, (int, float)) and 1 <= match_rank <= 18)
        or map_lower in NON_PREMIER_MAPS
    ):
        mode = "comp"

    return {
        "id": m.get("id") or m.get("game_id"),
        "map": raw_map,
        "source": raw_source,
        "mode": mode,
        "outcome": outcome,
        "score": f"{my_score} : {enemy_score}" if isinstance(my_score, (int, float)) and isinstance(enemy_score, (int, float)) else m.get("score"),
        "kills": my_stats.get("total_kills") if my_stats.get("total_kills") is not None else my_stats.get("kills"),
        "deaths": my_stats.get("total_deaths") if my_stats.get("total_deaths") is not None else my_stats.get("deaths"),
        "leetifyRating": my_stats.get("leetify_rating") if my_stats.get("leetify_rating") is not None else m.get("leetify_rating"),
        "hasBannedPlayer": bool(m.get("has_banned_player")),
        "finishedAt": m.get("finished_at") or m.get("created_at"),
    }


def build_combined_payload():
    payload = {
        "level": None,
        "elo": None,
        "profileUrl": f"https://www.faceit.com/en/players/{urllib.parse.quote(FACEIT_NICKNAME or 'SpEsHuL07')}",
        "premierRating": ENV_PREMIER_RATING,
        "leetify": None,
        "warnings": [],
        "error": None,
    }

    faceit_history_matches = []

    # 1. Fetch FACEIT CS2 ELO, Level & History
    if not FACEIT_API_KEY or FACEIT_API_KEY.startswith("your_"):
        payload["warnings"].append("FACEIT_API_KEY not set")
    else:
        auth_headers = {"Authorization": f"Bearer {FACEIT_API_KEY}"}
        player_data = None

        if FACEIT_NICKNAME and not FACEIT_NICKNAME.startswith("your_"):
            status, data = http_get_json(
                f"https://open.faceit.com/data/v4/players?nickname={urllib.parse.quote(FACEIT_NICKNAME)}&game=cs2",
                auth_headers,
            )
            if status == 200 and data:
                player_data = data

        if not player_data and STEAM_ID_64:
            status, data = http_get_json(
                f"https://open.faceit.com/data/v4/players?game=cs2&game_player_id={urllib.parse.quote(STEAM_ID_64)}",
                auth_headers,
            )
            if status == 200 and data:
                player_data = data
            else:
                payload["warnings"].append(f"FACEIT API {status}")

        if player_data:
            cs2 = (player_data.get("games") or {}).get("cs2") or {}
            payload["level"] = cs2.get("skill_level")
            payload["elo"] = cs2.get("faceit_elo")
            if player_data.get("faceit_url"):
                payload["profileUrl"] = player_data["faceit_url"].replace("{lang}", "en")
            elif player_data.get("nickname"):
                payload["profileUrl"] = f"https://www.faceit.com/en/players/{urllib.parse.quote(player_data['nickname'])}"

            player_id = player_data.get("player_id")
            if player_id:
                h_status, h_data = http_get_json(
                    f"https://open.faceit.com/data/v4/players/{urllib.parse.quote(player_id)}/history?game=cs2&limit=10",
                    auth_headers,
                )
                if h_status == 200 and h_data:
                    for item in h_data.get("items") or []:
                        results = item.get("results") or {}
                        winner_faction = results.get("winner")
                        teams = item.get("teams") or {}
                        f1_players = (teams.get("faction1") or {}).get("players") or []
                        in_f1 = any(p.get("player_id") == player_id for p in f1_players)
                        player_faction = "faction1" if in_f1 else "faction2"
                        score_obj = results.get("score") or {}
                        s1, s2 = score_obj.get("faction1"), score_obj.get("faction2")
                        my_score = s1 if in_f1 else s2
                        opp_score = s2 if in_f1 else s1
                        picks = (((item.get("voting") or {}).get("map") or {}).get("pick")) or []
                        finished_ts = item.get("finished_at")
                        finished_iso = (
                            datetime.datetime.fromtimestamp(finished_ts, tz=datetime.timezone.utc)
                            .isoformat()
                            .replace("+00:00", "Z")
                            if finished_ts
                            else None
                        )
                        faceit_history_matches.append({
                            "id": None,
                            "map": picks[0] if picks else "de_mirage",
                            "source": "faceit",
                            "mode": "faceit",
                            "outcome": ("W" if winner_faction == player_faction else "L") if winner_faction else "T",
                            "score": f"{my_score} : {opp_score}" if my_score is not None and opp_score is not None else None,
                            "kills": None,
                            "deaths": None,
                            "leetifyRating": None,
                            "hasBannedPlayer": False,
                            "finishedAt": finished_iso,
                        })

    # 2. Fetch Leetify Public CS API v3 Profile & Matches
    leetify_headers = {}
    if LEETIFY_API_KEY and not LEETIFY_API_KEY.startswith("your_"):
        leetify_headers["Authorization"] = f"Bearer {LEETIFY_API_KEY}"
        leetify_headers["_leetify_key"] = LEETIFY_API_KEY

    p_status, p_data = http_get_json(
        f"https://api-public.cs-prod.leetify.com/v3/profile?steam64_id={urllib.parse.quote(STEAM_ID_64)}",
        leetify_headers,
    )
    m_status, m_data = http_get_json(
        f"https://api-public.cs-prod.leetify.com/v3/profile/matches?steam64_id={urllib.parse.quote(STEAM_ID_64)}",
        leetify_headers,
    )

    if p_status == 200 and isinstance(p_data, dict):
        if isinstance(m_data, list):
            raw_matches = m_data
        elif isinstance(m_data, dict) and isinstance(m_data.get("matches"), list):
            raw_matches = m_data["matches"]
        else:
            raw_matches = p_data.get("recent_matches") or []

        normalized_matches = [normalize_leetify_match(m, STEAM_ID_64) for m in raw_matches[:20]]
        ranks = p_data.get("ranks") or {}
        live_premier = ranks.get("premier") if ranks.get("premier") is not None else ranks.get("premier_rank")
        if live_premier is not None:
            payload["premierRating"] = live_premier

        payload["leetify"] = {
            "name": p_data.get("name") or FACEIT_NICKNAME or "SpEsHuL07",
            "winrate": p_data.get("winrate"),
            "totalMatches": p_data.get("total_matches"),
            "ranks": ranks,
            "rating": p_data.get("rating") or {},
            "recentMatches": normalized_matches,
        }
    else:
        if p_status in (401, 403):
            payload["warnings"].append("LEETIFY_API_KEY missing or invalid")
        elif p_status == 404:
            payload["warnings"].append("Leetify profile private or not found")
        else:
            payload["warnings"].append(f"Leetify API {p_status}")

    if payload["leetify"]:
        has_leetify_faceit = any(m.get("mode") == "faceit" for m in payload["leetify"]["recentMatches"])
        if not has_leetify_faceit and faceit_history_matches:
            combined = payload["leetify"]["recentMatches"] + faceit_history_matches
            combined.sort(key=lambda x: x.get("finishedAt") or "", reverse=True)
            payload["leetify"]["recentMatches"] = combined
    elif faceit_history_matches:
        payload["leetify"] = {
            "name": FACEIT_NICKNAME or "SpEsHuL07",
            "winrate": None,
            "totalMatches": None,
            "ranks": {},
            "rating": {},
            "recentMatches": faceit_history_matches,
        }

    if payload["level"] is None and payload["elo"] is None and not payload["leetify"] and payload["warnings"]:
        payload["error"] = " | ".join(payload["warnings"])

    return payload


class LocalNetlifyHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/.netlify/functions/") or parsed.path.startswith("/api/"):
            payload = build_combined_payload()
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, format, *args):
        if "/functions/" in args[0] or "404" in str(args[1]):
            super().log_message(format, *args)


if __name__ == "__main__":
    print("========================================")
    print(" Running Live Stats Auto-Test...")
    print("========================================")
    result = build_combined_payload()
    print(f"FACEIT  : Level {result['level']} | {result['elo']} Elo")
    print(f"Premier : {result['premierRating']}")
    print(f"Leetify : {'OK (' + str(len(result['leetify']['recentMatches'])) + ' matches)' if result['leetify'] else 'Unavailable'}")
    if result["warnings"]:
        print(f"Warnings: {', '.join(result['warnings'])}")
    print("========================================\n")

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("", PORT), LocalNetlifyHandler) as httpd:
        url = f"http://localhost:{PORT}"
        print(f"Serving SpEsHuL07 Hub at {url} (Press Ctrl+C to stop)")
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")