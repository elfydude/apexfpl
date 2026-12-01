"""
player_profile_engine.py
Player "portfolio" profile builder for Apex FPL.

Assembles, for a single FPL player:
  * the current-season gameweek log (official FPL element-summary, live with TTL cache)
  * per-gameweek logs for the previous 3 seasons (archived from the public
    vaastav/Fantasy-Premier-League dataset, matched across seasons by the stable FPL `code`)
  * price (value) history across every gameweek of every season
  * on-demand FotMob per-match stats for any fixture in the log
"""

import asyncio
import csv
import io
import json
import logging
import os
import re
import threading
import time
import unicodedata
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("PlayerProfile")

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..")) if os.path.exists(os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "data"))) else os.path.abspath(os.path.dirname(__file__))
CACHE_DIR = os.path.join(BASE_DIR, "data")
ARCHIVE_DIR = os.path.join(CACHE_DIR, "season_gw_archive")
FOTMOB_MATCH_DIR = os.path.join(CACHE_DIR, "fotmob_match_stats")
MATCH_HISTORY_CACHE_FILE = os.path.join(CACHE_DIR, "player_match_history_cache.json")

VAASTAV_BASE = "https://raw.githubusercontent.com/vaastav/Fantasy-Premier-League/master/data"
FOTMOB_PL_ID = 47
PAST_SEASONS_COUNT = 3
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36"}

# Per-fixture fields kept in the gameweek log (order matters: archive rows are stored as arrays)
GW_FIELDS: List[str] = [
    "round", "fixture", "kickoff_time", "opponent_team", "was_home", "team_h_score", "team_a_score",
    "minutes", "starts", "total_points", "goals_scored", "assists", "clean_sheets", "goals_conceded",
    "own_goals", "penalties_saved", "penalties_missed", "yellow_cards", "red_cards", "saves", "bonus", "bps",
    "influence", "creativity", "threat", "ict_index",
    "expected_goals", "expected_assists", "expected_goal_involvements", "expected_goals_conceded",
    "defensive_contribution", "clearances_blocks_interceptions", "recoveries", "tackles",
    "value", "selected", "transfers_balance", "transfers_in", "transfers_out",
]
FLOAT_FIELDS = {"influence", "creativity", "threat", "ict_index", "expected_goals", "expected_assists",
                "expected_goal_involvements", "expected_goals_conceded"}
STR_FIELDS = {"kickoff_time"}
BOOL_FIELDS = {"was_home"}

CURRENT_TTL = 15 * 60          # FPL element-summary refresh interval
CURRENT_ARCHIVE_TTL = 6 * 3600  # vaastav current-season fallback refresh interval


# ----------------------------------------------------------------------------- helpers
def _http_bytes(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _norm(s: Any) -> str:
    s = unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9 ]", "", s.lower().replace("-", " ")).strip()


def _coerce(field: str, raw: Any) -> Any:
    if field in STR_FIELDS:
        return raw or None
    if field in BOOL_FIELDS:
        return str(raw).strip().lower() in ("true", "1")
    if raw is None or raw == "":
        return None if field in ("team_h_score", "team_a_score") else 0
    try:
        if field in FLOAT_FIELDS:
            return round(float(raw), 2)
        return int(float(raw))
    except (TypeError, ValueError):
        return 0


def season_slug(start_year: int) -> str:
    return f"{start_year}-{(start_year + 1) % 100:02d}"


def season_label(slug: str) -> str:
    return slug.replace("-", "/")


def fotmob_season_str(slug: str) -> str:
    y = int(slug[:4])
    return f"{y}/{y + 1}"


# Team-name canonicalisation shared by FPL (short names like "Nott'm Forest") and FotMob ("Nottingham Forest")
_TEAM_ALIASES = {
    "man city": "manchester city", "man utd": "manchester united", "man united": "manchester united",
    "spurs": "tottenham", "tottenham hotspur": "tottenham", "nottm forest": "nottingham forest",
    "notts forest": "nottingham forest", "wolves": "wolverhampton", "wolverhampton wanderers": "wolverhampton",
    "brighton and hove albion": "brighton", "brighton hove albion": "brighton", "afc bournemouth": "bournemouth",
    "west ham united": "west ham", "newcastle united": "newcastle", "leeds united": "leeds",
    "leicester city": "leicester", "ipswich town": "ipswich", "luton town": "luton", "sheffield utd": "sheffield united",
    "hull city": "hull", "coventry city": "coventry", "norwich city": "norwich", "cardiff city": "cardiff",
}


def canon_team(name: str) -> str:
    n = _norm(name).replace("  ", " ")
    return _TEAM_ALIASES.get(n, n)


# ----------------------------------------------------------------------------- engine
class PlayerProfileEngine:
    def __init__(self, engine: Any):
        self.engine = engine
        self._lock = threading.Lock()
        self._archives: Dict[str, Dict[str, Any]] = {}
        self._archive_loaded_at: Dict[str, float] = {}
        self._current_cache: Dict[int, Tuple[float, Dict[str, Any]]] = {}
        self._fm_fixtures: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
        self._fm_match_cache: Dict[str, Dict[str, Any]] = {}
        os.makedirs(ARCHIVE_DIR, exist_ok=True)
        os.makedirs(FOTMOB_MATCH_DIR, exist_ok=True)

    # ------------------------------------------------------------------ seasons
    def _bootstrap(self) -> Dict[str, Any]:
        fpl = getattr(self.engine, "fpl", None)
        data = getattr(fpl, "bootstrap_data", None) if fpl else None
        if not data and fpl is not None:
            try:
                data = fpl.fetch_bootstrap_static()
            except Exception:
                data = None
        if not data:
            path = os.path.join(CACHE_DIR, "fpl_bootstrap_cache.json")
            if os.path.exists(path):
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
        return data or {}

    def current_season_start_year(self) -> int:
        events = self._bootstrap().get("events") or []
        for ev in events:
            dl = ev.get("deadline_time")
            if dl:
                try:
                    return int(dl[:4])
                except ValueError:
                    pass
        now = datetime.now(timezone.utc)
        return now.year if now.month >= 7 else now.year - 1

    def season_slugs(self) -> Tuple[str, List[str]]:
        y = self.current_season_start_year()
        return season_slug(y), [season_slug(y - i) for i in range(1, PAST_SEASONS_COUNT + 1)]

    # ------------------------------------------------------------------ archive (vaastav)
    def _archive_path(self, slug: str) -> str:
        return os.path.join(ARCHIVE_DIR, f"{slug}.json")

    def build_archive(self, slug: str) -> Dict[str, Any]:
        """Downloads one season of per-gameweek data and indexes it by stable player `code`."""
        logger.info(f"Building season archive {slug} from vaastav dataset...")
        teams_csv = _http_bytes(f"{VAASTAV_BASE}/{slug}/teams.csv").decode("utf-8-sig")
        players_csv = _http_bytes(f"{VAASTAV_BASE}/{slug}/players_raw.csv").decode("utf-8-sig")
        gw_csv = _http_bytes(f"{VAASTAV_BASE}/{slug}/gws/merged_gw.csv", timeout=60).decode("utf-8-sig", errors="replace")

        teams: Dict[str, Dict[str, Any]] = {}
        name_to_team: Dict[str, str] = {}
        for t in csv.DictReader(io.StringIO(teams_csv)):
            teams[str(t["id"])] = {"name": t.get("name"), "short": t.get("short_name")}
            name_to_team[t.get("name", "")] = str(t["id"])

        id_to_code: Dict[str, str] = {}
        players: Dict[str, Dict[str, Any]] = {}
        pos_map = {"1": "GKP", "2": "DEF", "3": "MID", "4": "FWD", "5": "MGR"}
        for p in csv.DictReader(io.StringIO(players_csv)):
            code = str(p.get("code") or "").strip()
            if not code:
                continue
            id_to_code[str(p["id"])] = code
            players[code] = {
                "element": int(p["id"]),
                "web_name": p.get("web_name"),
                "position": pos_map.get(str(p.get("element_type")), ""),
                "team": str(p.get("team") or ""),
                "season_points": _coerce("total_points", p.get("total_points")),
                "start_cost": _coerce("value", p.get("now_cost")) - _coerce("value", p.get("cost_change_start")),
                "end_cost": _coerce("value", p.get("now_cost")),
                "rows": [],
            }

        for r in csv.DictReader(io.StringIO(gw_csv)):
            code = id_to_code.get(str(r.get("element")))
            if not code or code not in players:
                continue
            row = [_coerce(f, r.get(f)) for f in GW_FIELDS]
            team_id = name_to_team.get(r.get("team") or "", players[code]["team"])
            row.append(team_id)
            players[code]["rows"].append(row)

        for p in players.values():
            p["rows"].sort(key=lambda x: (x[0], x[2] or ""))
        players = {c: p for c, p in players.items() if p["rows"] or p["season_points"]}

        archive = {"season": slug, "built_at": time.time(), "fields": GW_FIELDS + ["team"],
                   "teams": teams, "players": players}
        with open(self._archive_path(slug), "w", encoding="utf-8") as f:
            json.dump(archive, f, separators=(",", ":"))
        logger.info(f"Season archive {slug}: {len(players)} players indexed.")
        return archive

    def get_archive(self, slug: str, max_age: Optional[float] = None) -> Optional[Dict[str, Any]]:
        with self._lock:
            arc = self._archives.get(slug)
            if arc and (max_age is None or time.time() - arc.get("built_at", 0) < max_age):
                return arc
            path = self._archive_path(slug)
            if os.path.exists(path):
                try:
                    with open(path, "r", encoding="utf-8") as f:
                        arc = json.load(f)
                    if max_age is None or time.time() - arc.get("built_at", 0) < max_age:
                        self._archives[slug] = arc
                        return arc
                except Exception as e:
                    logger.warning(f"Archive read error {slug}: {e}")
            try:
                arc = self.build_archive(slug)
                self._archives[slug] = arc
                return arc
            except Exception as e:
                logger.warning(f"Could not build archive {slug}: {e}")
                stale = self._archives.get(slug)
                if stale:
                    return stale
                if os.path.exists(path):
                    try:
                        with open(path, "r", encoding="utf-8") as f:
                            return json.load(f)
                    except Exception:
                        pass
                return None

    # ------------------------------------------------------------------ current season (FPL)
    def _fetch_element_summary(self, element_id: int) -> Optional[Dict[str, Any]]:
        try:
            raw = _http_bytes(f"https://fantasy.premierleague.com/api/element-summary/{element_id}/", timeout=10)
            return json.loads(raw.decode("utf-8"))
        except Exception as e:
            logger.info(f"element-summary fetch failed for {element_id}: {e}")
            return None

    def _current_history(self, element_id: int, code: Optional[str]) -> Tuple[List[Dict[str, Any]], str]:
        cached = self._current_cache.get(element_id)
        if cached and time.time() - cached[0] < CURRENT_TTL:
            return cached[1]["history"], cached[1]["source"]

        summary = self._fetch_element_summary(element_id)
        if summary and isinstance(summary.get("history"), list):
            hist = [{f: _coerce(f, h.get(f)) for f in GW_FIELDS} for h in summary["history"]]
            self._current_cache[element_id] = (time.time(), {"history": hist, "source": "fpl-live"})
            return hist, "fpl-live"

        # Fallback 1: vaastav current-season archive
        cur_slug, _ = self.season_slugs()
        if code:
            arc = self.get_archive(cur_slug, max_age=CURRENT_ARCHIVE_TTL)
            if arc and code in arc["players"]:
                fields = arc["fields"]
                hist = [dict(zip(fields, row)) for row in arc["players"][code]["rows"]]
                return hist, "archive"

        # Fallback 2: local match-history cache
        if os.path.exists(MATCH_HISTORY_CACHE_FILE):
            try:
                with open(MATCH_HISTORY_CACHE_FILE, "r", encoding="utf-8") as f:
                    entry = json.load(f).get(str(element_id))
                if entry and entry.get("history"):
                    return [{f: _coerce(f, h.get(f)) for f in GW_FIELDS} for h in entry["history"]], "cache"
            except Exception:
                pass
        return [], "none"

    # ------------------------------------------------------------------ assembly
    @staticmethod
    def _decorate_rows(rows: List[Dict[str, Any]], teams: Dict[str, Dict[str, Any]], own_team: Optional[str]) -> List[Dict[str, Any]]:
        out = []
        for r in rows:
            opp = teams.get(str(r.get("opponent_team")), {})
            team_id = str(r.get("team") or own_team or "")
            own = teams.get(team_id, {})
            hs, as_ = r.get("team_h_score"), r.get("team_a_score")
            result = None
            if hs is not None and as_ is not None:
                gf, ga = (hs, as_) if r.get("was_home") else (as_, hs)
                result = "W" if gf > ga else ("L" if gf < ga else "D")
            row = dict(r)
            row.pop("team", None)
            row.update({
                "opponent_name": opp.get("name"), "opponent_short": opp.get("short"),
                "team_name": own.get("name"), "team_short": own.get("short"),
                "result": result,
                "score": f"{hs}-{as_}" if hs is not None and as_ is not None else None,
                "price": round((r.get("value") or 0) / 10.0, 1),
            })
            out.append(row)
        return out

    @staticmethod
    def _totals(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
        sum_keys = ["total_points", "minutes", "starts", "goals_scored", "assists", "clean_sheets", "goals_conceded",
                    "bonus", "bps", "saves", "yellow_cards", "red_cards", "own_goals", "penalties_saved",
                    "penalties_missed", "defensive_contribution", "expected_goals", "expected_assists",
                    "expected_goal_involvements", "expected_goals_conceded", "ict_index"]
        t: Dict[str, Any] = {k: 0 for k in sum_keys}
        for r in rows:
            for k in sum_keys:
                t[k] += r.get(k) or 0
        for k in ("expected_goals", "expected_assists", "expected_goal_involvements", "expected_goals_conceded", "ict_index"):
            t[k] = round(t[k], 2)
        apps = sum(1 for r in rows if (r.get("minutes") or 0) > 0)
        gw_points: Dict[int, int] = {}
        for r in rows:
            gw_points[r["round"]] = gw_points.get(r["round"], 0) + (r.get("total_points") or 0)
        played_gws = {r["round"] for r in rows if (r.get("minutes") or 0) > 0}
        returns = sum(1 for g in played_gws if gw_points.get(g, 0) >= 5)
        prices = [r["price"] for r in rows if r.get("price")]
        t.update({
            "appearances": apps,
            "gameweeks": len(gw_points),
            "points_per_90": round(t["total_points"] / t["minutes"] * 90, 2) if t["minutes"] else 0,
            "points_per_app": round(t["total_points"] / apps, 2) if apps else 0,
            "returns": returns,
            "return_rate": round(returns / len(played_gws) * 100) if played_gws else 0,
            "best_gw": max(gw_points.items(), key=lambda kv: kv[1])[0] if gw_points else None,
            "best_gw_points": max(gw_points.values()) if gw_points else 0,
            "start_price": prices[0] if prices else None,
            "end_price": prices[-1] if prices else None,
            "min_price": min(prices) if prices else None,
            "max_price": max(prices) if prices else None,
        })
        if prices:
            t["price_change"] = round(prices[-1] - prices[0], 1)
            avg_price = sum(prices) / len(prices)
            t["points_per_million"] = round(t["total_points"] / avg_price, 1) if avg_price else 0
        return t

    def _bootstrap_element(self, element_id: int) -> Dict[str, Any]:
        for el in self._bootstrap().get("elements") or []:
            if el.get("id") == element_id:
                return el
        return {}

    def build_profile(self, element_id: int) -> Optional[Dict[str, Any]]:
        player = (getattr(self.engine, "players_by_id", {}) or {}).get(element_id)
        el = self._bootstrap_element(element_id)
        if not player and not el:
            return None
        player = player or {}
        code = str(el.get("code") or "") or None
        cur_slug, past_slugs = self.season_slugs()

        boot = self._bootstrap()
        cur_teams = {str(t["id"]): {"name": t.get("name"), "short": t.get("short_name")} for t in boot.get("teams") or []}

        own_cur = cur_teams.get(str(el.get("team") or player.get("team_id") or ""), {})
        pos_map = {1: "GKP", 2: "DEF", 3: "MID", 4: "FWD"}
        seasons: List[Dict[str, Any]] = []
        cur_rows, source = self._current_history(element_id, code)
        cur_rows = self._decorate_rows(cur_rows, cur_teams, str(el.get("team") or player.get("team_id") or ""))
        seasons.append({
            "slug": cur_slug, "label": season_label(cur_slug), "is_current": True, "source": source,
            "team_short": player.get("team_short") or own_cur.get("short"), "team_name": player.get("team_name") or own_cur.get("name"),
            "position": player.get("position") or pos_map.get(el.get("element_type")),
            "gameweeks": cur_rows, "totals": self._totals(cur_rows),
        })

        for slug in past_slugs:
            arc = self.get_archive(slug)
            if not arc or not code or code not in arc["players"]:
                continue
            p = arc["players"][code]
            fields = arc["fields"]
            rows = [dict(zip(fields, r)) for r in p["rows"]]
            rows = self._decorate_rows(rows, arc["teams"], p.get("team"))
            if not rows:
                continue
            team = arc["teams"].get(str(p.get("team")), {})
            seasons.append({
                "slug": slug, "label": season_label(slug), "is_current": False, "source": "archive",
                "team_short": team.get("short"), "team_name": team.get("name"), "position": p.get("position"),
                "gameweeks": rows, "totals": self._totals(rows),
            })

        photo_code = (el.get("photo") or "").replace(".jpg", "").replace(".png", "") or (code or "")
        if photo_code and not photo_code.startswith("p"):
            photo_code = "p" + photo_code
        bio_keys = ["id", "web_name", "full_name", "team_name", "team_short", "position", "cost", "total_points",
                    "selected_by_percent", "form", "points_per_game", "fotmob_id", "fotmob_rating", "xp_next",
                    "injury_reason", "is_unavailable", "is_doubtful", "predicted_price"]
        bio = {k: player.get(k) for k in bio_keys if k in player}
        bio.update({
            "id": element_id,
            "code": code,
            "web_name": bio.get("web_name") or el.get("web_name"),
            "team_name": bio.get("team_name") or own_cur.get("name"),
            "team_short": bio.get("team_short") or own_cur.get("short"),
            "position": bio.get("position") or pos_map.get(el.get("element_type")),
            "total_points": bio.get("total_points") if bio.get("total_points") is not None else el.get("total_points"),
            "selected_by_percent": bio.get("selected_by_percent") if bio.get("selected_by_percent") is not None else float(el.get("selected_by_percent") or 0),
            "form": bio.get("form") if bio.get("form") is not None else float(el.get("form") or 0),
            "full_name": bio.get("full_name") or f"{el.get('first_name', '')} {el.get('second_name', '')}".strip(),
            "cost": bio.get("cost") or round((el.get("now_cost") or 0) / 10, 1),
            "status": el.get("status"),
            "news": el.get("news"),
            "photo_url": f"https://resources.premierleague.com/premierleague/photos/players/110x140/{photo_code}.png" if photo_code else None,
            "photo_url_fallback": f"https://resources.premierleague.com/premierleague25/photos/players/110x140/{photo_code}.png" if photo_code else None,
            "cost_change_start": round((el.get("cost_change_start") or 0) / 10, 1),
            "cost_change_event": round((el.get("cost_change_event") or 0) / 10, 1),
            "transfers_in_event": el.get("transfers_in_event"),
            "transfers_out_event": el.get("transfers_out_event"),
            "birth_date": el.get("birth_date"),
            "squad_number": el.get("squad_number"),
        })
        return {"player": bio, "seasons": seasons, "current_season": cur_slug, "past_seasons": past_slugs,
                "generated_at": datetime.now(timezone.utc).isoformat()}

    # ------------------------------------------------------------------ FotMob per-match stats
    def _run_async(self, coro_factory):
        result: Dict[str, Any] = {}

        def runner():
            try:
                result["value"] = asyncio.run(coro_factory())
            except Exception as e:  # pragma: no cover - network dependent
                result["error"] = e

        t = threading.Thread(target=runner, daemon=True)
        t.start()
        t.join(timeout=25)
        if "error" in result:
            raise result["error"]
        return result.get("value")

    def _fm_get(self, method: str, *args):
        async def go():
            from fotmob import FotMob
            fm = FotMob()
            try:
                return await getattr(fm, method)(*args)
            finally:
                try:
                    await fm.close()
                except Exception:
                    pass
        return self._run_async(go)

    @staticmethod
    def _flatten_fixtures(data: Any) -> List[Dict[str, Any]]:
        if isinstance(data, list):
            return [m for m in data if isinstance(m, dict)]
        if isinstance(data, dict):
            for key in ("matches", "fixtures", "allMatches"):
                v = data.get(key)
                if isinstance(v, list):
                    return v
                if isinstance(v, dict) and isinstance(v.get("allMatches"), list):
                    return v["allMatches"]
        return []

    def _fotmob_fixtures(self, slug: str) -> List[Dict[str, Any]]:
        cur_slug, _ = self.season_slugs()
        ttl = 3 * 3600 if slug == cur_slug else 30 * 86400
        cached = self._fm_fixtures.get(slug)
        if cached and time.time() - cached[0] < ttl:
            return cached[1]
        path = os.path.join(FOTMOB_MATCH_DIR, f"fixtures_{slug}.json")
        if os.path.exists(path) and time.time() - os.path.getmtime(path) < ttl:
            try:
                with open(path, "r", encoding="utf-8") as f:
                    fx = json.load(f)
                self._fm_fixtures[slug] = (time.time(), fx)
                return fx
            except Exception:
                pass
        try:
            raw = self._fm_get("get_league_fixtures", FOTMOB_PL_ID, fotmob_season_str(slug))
            fx = []
            for m in self._flatten_fixtures(raw):
                st = m.get("status") or {}
                fx.append({
                    "id": m.get("id"),
                    "home": (m.get("home") or {}).get("name"), "home_id": (m.get("home") or {}).get("id"),
                    "away": (m.get("away") or {}).get("name"), "away_id": (m.get("away") or {}).get("id"),
                    "utc": st.get("utcTime") or m.get("utcTime"),
                    "score": st.get("scoreStr"),
                    "finished": bool(st.get("finished")),
                    "page_url": m.get("pageUrl"),
                })
            if fx:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(fx, f)
                self._fm_fixtures[slug] = (time.time(), fx)
            return fx
        except Exception as e:
            logger.warning(f"FotMob fixtures fetch failed ({slug}): {e}")
            if os.path.exists(path):
                with open(path, "r", encoding="utf-8") as f:
                    return json.load(f)
            return []

    @staticmethod
    def match_fotmob_fixture(fixtures: List[Dict[str, Any]], home: str, away: str, kickoff: Optional[str]) -> Optional[Dict[str, Any]]:
        h, a = canon_team(home), canon_team(away)
        ko = None
        if kickoff:
            try:
                ko = datetime.fromisoformat(kickoff.replace("Z", "+00:00"))
            except ValueError:
                ko = None
        best, best_score = None, -1.0
        for m in fixtures:
            mh, ma = canon_team(m.get("home") or ""), canon_team(m.get("away") or "")
            score = 0.0
            score += 2 if mh == h else (1 if (h in mh or mh in h) and h and mh else 0)
            score += 2 if ma == a else (1 if (a in ma or ma in a) and a and ma else 0)
            if score < 2:
                continue
            if ko and m.get("utc"):
                try:
                    mt = datetime.fromisoformat(str(m["utc"]).replace("Z", "+00:00"))
                    diff_h = abs((mt - ko).total_seconds()) / 3600
                    if diff_h > 72:
                        continue
                    score += max(0.0, 1 - diff_h / 72)
                except ValueError:
                    pass
            if score > best_score:
                best, best_score = m, score
        return best

    def _fotmob_match_details(self, match_id: Any) -> Optional[Dict[str, Any]]:
        key = str(match_id)
        if key in self._fm_match_cache:
            return self._fm_match_cache[key]
        path = os.path.join(FOTMOB_MATCH_DIR, f"match_{key}.json")
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    d = json.load(f)
                self._fm_match_cache[key] = d
                return d
            except Exception:
                pass
        try:
            raw = self._fm_get("get_match_details", int(match_id))
        except Exception as e:
            logger.warning(f"FotMob match details failed ({match_id}): {e}")
            return None
        if not isinstance(raw, dict):
            return None
        compact = self.compact_match_details(raw)
        finished = compact.get("finished")
        if finished:
            try:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(compact, f, separators=(",", ":"))
            except Exception:
                pass
        self._fm_match_cache[key] = compact
        return compact

    @staticmethod
    def _fmt_stat(stat: Dict[str, Any]) -> Tuple[Any, str]:
        """Returns (numeric_value, display_string) for a FotMob stat payload."""
        if not isinstance(stat, dict):
            return stat, str(stat)
        v, tot, typ = stat.get("value"), stat.get("total"), stat.get("type")
        if typ in ("fractionWithPercentage",) and tot:
            pct = round((v or 0) / tot * 100) if tot else 0
            return v, f"{v}/{tot} ({pct}%)"
        if typ == "fraction" and tot is not None:
            return v, f"{v}/{tot}"
        if isinstance(v, float):
            return v, f"{v:.2f}".rstrip("0").rstrip(".")
        return v, "" if v is None else str(v)

    @classmethod
    def compact_match_details(cls, raw: Dict[str, Any]) -> Dict[str, Any]:
        general = raw.get("general") or {}
        header = raw.get("header") or {}
        content = raw.get("content") or {}
        teams = header.get("teams") or []
        status = header.get("status") or {}
        out = {
            "match_id": general.get("matchId"),
            "home": (teams[0] if len(teams) > 0 else {}).get("name") or (general.get("homeTeam") or {}).get("name"),
            "away": (teams[1] if len(teams) > 1 else {}).get("name") or (general.get("awayTeam") or {}).get("name"),
            "home_score": (teams[0] if len(teams) > 0 else {}).get("score"),
            "away_score": (teams[1] if len(teams) > 1 else {}).get("score"),
            "finished": bool(status.get("finished") or general.get("finished")),
            "utc": status.get("utcTime") or general.get("matchTimeUTCDate"),
            "players": {},
        }
        player_stats = content.get("playerStats") or {}
        shots = (content.get("shotmap") or {}).get("shots") or []
        shots_by_pid: Dict[str, List[Dict[str, Any]]] = {}
        for s in shots:
            pid = str(s.get("playerId") or "")
            if pid:
                shots_by_pid.setdefault(pid, []).append({
                    "x": s.get("x"), "y": s.get("y"), "min": s.get("min"), "eventType": s.get("eventType"),
                    "xg": s.get("expectedGoals"), "xgot": s.get("expectedGoalsOnTarget"),
                    "situation": s.get("situation"), "shotType": s.get("shotType"), "isOnTarget": s.get("isOnTarget"),
                })
        if isinstance(player_stats, dict):
            for pid, p in player_stats.items():
                groups = []
                for g in p.get("stats") or []:
                    items = []
                    stats = g.get("stats") or {}
                    iterable = stats.items() if isinstance(stats, dict) else [(s.get("title"), s) for s in stats]
                    for label, sdef in iterable:
                        if not isinstance(sdef, dict):
                            continue
                        val, disp = cls._fmt_stat(sdef.get("stat") or {})
                        if disp in ("", "None"):
                            continue
                        items.append({"label": label, "key": sdef.get("key"), "value": val, "display": disp})
                    if items:
                        groups.append({"title": g.get("title"), "key": g.get("key"), "stats": items})
                rating = None
                for g in groups:
                    for it in g["stats"]:
                        if it.get("key") == "rating_title" or (it["label"] or "").lower() == "fotmob rating":
                            rating = it["value"]
                out["players"][str(pid)] = {
                    "name": p.get("name"), "id": p.get("id") or pid, "team_id": p.get("teamId"),
                    "team_name": p.get("teamName"), "is_goalkeeper": p.get("isGoalkeeper"),
                    "rating": rating, "groups": groups, "shots": shots_by_pid.get(str(pid), []),
                }
        return out

    def match_stats(self, element_id: int, slug: str, fixture_id: int) -> Dict[str, Any]:
        profile_player = (getattr(self.engine, "players_by_id", {}) or {}).get(element_id) or {}
        el = self._bootstrap_element(element_id)
        cur_slug, past = self.season_slugs()
        if slug not in [cur_slug] + past:
            return {"success": False, "error": "Unknown season"}

        # Locate the fixture row in the player's log
        profile = self.build_profile(element_id)
        if not profile:
            return {"success": False, "error": "Player not found"}
        season = next((s for s in profile["seasons"] if s["slug"] == slug), None)
        row = next((r for r in (season or {}).get("gameweeks", []) if r.get("fixture") == fixture_id), None)
        if not row:
            return {"success": False, "error": "Fixture not in player log"}

        home, away = (row["team_name"], row["opponent_name"]) if row.get("was_home") else (row["opponent_name"], row["team_name"])
        search_url = "https://www.google.com/search?q=" + urllib.request.quote(f"fotmob {home} vs {away} {(row.get('kickoff_time') or '')[:10]}")
        base = {"success": True, "season": slug, "fixture": fixture_id, "home": home, "away": away,
                "kickoff_time": row.get("kickoff_time"), "score": row.get("score"),
                "fotmob_url": search_url, "fotmob_match_id": None, "stats": None}

        fixtures = self._fotmob_fixtures(slug)
        fm = self.match_fotmob_fixture(fixtures, home or "", away or "", row.get("kickoff_time"))
        if not fm:
            base["note"] = "Could not reach FotMob for this match right now."
            return base
        base["fotmob_match_id"] = fm.get("id")
        page = fm.get("page_url")
        base["fotmob_url"] = f"https://www.fotmob.com{page}" if page and page.startswith("/") else f"https://www.fotmob.com/match/{fm.get('id')}"

        if (row.get("minutes") or 0) == 0:
            base["note"] = "Did not play in this match."
            return base

        details = self._fotmob_match_details(fm["id"])
        if not details:
            base["note"] = "FotMob match stats unavailable right now."
            return base

        players = details.get("players") or {}
        fmid = str(profile_player.get("fotmob_id") or "")
        entry = players.get(fmid) if fmid else None
        if not entry:
            full = _norm(f"{el.get('first_name', '')} {el.get('second_name', '')}")
            web = _norm(el.get("web_name") or profile_player.get("web_name"))
            sur = _norm(el.get("second_name"))
            for p in players.values():
                n = _norm(p.get("name"))
                if n and (n == full or n == web or (sur and n.endswith(sur)) or (web and n.endswith(web))):
                    entry = p
                    break
        if not entry:
            base["note"] = "Player not found in FotMob's stats for this match."
            return base
        base["stats"] = entry
        return base


_instance: Optional[PlayerProfileEngine] = None


def get_profile_engine(engine: Any) -> PlayerProfileEngine:
    global _instance
    if _instance is None:
        _instance = PlayerProfileEngine(engine)
    return _instance


if __name__ == "__main__":
    # Pre-build past-season archives:  python python/player_profile_engine.py
    logging.basicConfig(level=logging.INFO)
    ppe = PlayerProfileEngine(engine=None)
    cur, past = ppe.season_slugs()
    for s in past + [cur]:
        ppe.get_archive(s, max_age=0 if s == cur else None)
