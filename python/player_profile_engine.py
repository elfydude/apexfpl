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
        self._fm_stores: Dict[str, Tuple[float, Dict[str, Any]]] = {}
        self._harvest_lock = threading.Lock()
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
        fm_id = str(player.get("fotmob_id") or "")
        name_keys = {_norm(f"{el.get('first_name', '')} {el.get('second_name', '')}"), _norm(el.get("web_name")),
                     _norm(player.get("full_name"))} - {""}
        surname = _norm(el.get("second_name"))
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

        catalog_used: Dict[str, str] = {}
        for s in seasons:
            for label, group in self._attach_fotmob(s["gameweeks"], s["slug"], fm_id, name_keys, surname).items():
                catalog_used.setdefault(label, group)
            s["fotmob_matches"] = sum(1 for r in s["gameweeks"] if r.get("fm"))
        catalog = self._ordered_catalog(catalog_used)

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
                "fotmob_catalog": catalog, "percentiles": self.percentiles(element_id),
                "generated_at": datetime.now(timezone.utc).isoformat()}

    # ------------------------------------------------------------------ percentiles
    def percentiles(self, element_id: int) -> Dict[str, Any]:
        """Current-season percentile ranks against players in the same position."""
        els = self._bootstrap().get("elements") or []
        me = next((e for e in els if e.get("id") == element_id), None)
        if not me:
            return {"metrics": []}
        etype = me.get("element_type")
        pos = {1: "GKP", 2: "DEF", 3: "MID", 4: "FWD"}.get(etype, "")
        pool = [e for e in els if e.get("element_type") == etype]
        max_min = max([int(e.get("minutes") or 0) for e in pool] or [0])
        threshold = max(90, int(max_min * 0.2))
        qualified = [e for e in pool if int(e.get("minutes") or 0) >= threshold]
        if me not in qualified:
            qualified.append(me)
        players = getattr(self.engine, "players_by_id", {}) or {}

        def f(key):
            return lambda e: float(e.get(key) or 0)

        def fm_rating(e):
            r = (players.get(e.get("id")) or {}).get("fotmob_rating")
            return float(r) if r and float(r) > 0 else None

        def ppm(e):
            cost = (e.get("now_cost") or 0) / 10
            return float(e.get("total_points") or 0) / cost if cost else None

        specific = {
            "GKP": [("saves_per_90", "Saves per 90", f("saves_per_90"), 2), ("clean_sheets_per_90", "Clean sheets per 90", f("clean_sheets_per_90"), 2)],
            "DEF": [("clean_sheets_per_90", "Clean sheets per 90", f("clean_sheets_per_90"), 2), ("defensive_contribution_per_90", "Def. contribution per 90", f("defensive_contribution_per_90"), 1)],
            "MID": [("xgi_90", "xGI per 90", f("expected_goal_involvements_per_90"), 2), ("defensive_contribution_per_90", "Def. contribution per 90", f("defensive_contribution_per_90"), 1)],
            "FWD": [("xg_90", "xG per 90", f("expected_goals_per_90"), 2), ("xgi_90", "xGI per 90", f("expected_goal_involvements_per_90"), 2)],
        }.get(pos, [])
        metrics_def = [
            ("total_points", "Total points", f("total_points"), 0),
            ("points_per_game", "Points per match", f("points_per_game"), 1),
            ("form", "Form", f("form"), 1),
            *specific,
            ("fotmob_rating", "FotMob rating", fm_rating, 2),
            ("points_per_million", "Points per £m", ppm, 1),
            ("selected_by_percent", "Selected by", f("selected_by_percent"), 1),
        ]
        out = []
        for key, label, getter, dp in metrics_def:
            v = getter(me)
            if v is None:
                continue
            vals = [x for x in (getter(e) for e in qualified) if x is not None]
            if len(vals) < 5:
                continue
            below = sum(1 for x in vals if x < v)
            equal = sum(1 for x in vals if x == v)
            pct = round((below + 0.5 * equal) / len(vals) * 100)
            rank = 1 + sum(1 for x in vals if x > v)
            out.append({"key": key, "label": label, "value": round(v, dp), "decimals": dp,
                        "percentile": max(0, min(100, pct)), "rank": rank, "of": len(vals)})
        return {"position": pos, "min_minutes": threshold, "pool_size": len(qualified), "metrics": out}

    # ------------------------------------------------------------------ FotMob season-wide per-match store
    def _fm_store_path(self, slug: str) -> str:
        return os.path.join(FOTMOB_MATCH_DIR, f"season_{slug}.json")

    def load_fm_store(self, slug: str) -> Optional[Dict[str, Any]]:
        path = self._fm_store_path(slug)
        if not os.path.exists(path):
            return None
        mtime = os.path.getmtime(path)
        cached = self._fm_stores.get(slug)
        if cached and cached[0] == mtime:
            return cached[1]
        try:
            with open(path, "r", encoding="utf-8") as fh:
                store = json.load(fh)
        except Exception as e:
            logger.warning(f"FotMob store read error {slug}: {e}")
            return cached[1] if cached else None
        index: Dict[Tuple[str, str], List[Tuple[Optional[datetime], str]]] = {}
        for mid, m in (store.get("matches") or {}).items():
            try:
                dt = datetime.fromisoformat(str(m.get("utc")).replace("Z", "+00:00")) if m.get("utc") else None
            except ValueError:
                dt = None
            index.setdefault((canon_team(m.get("home") or ""), canon_team(m.get("away") or "")), []).append((dt, mid))
        view = {"stats": store.get("stats") or [], "matches": store.get("matches") or {}, "index": index}
        self._fm_stores[slug] = (mtime, view)
        return view

    def _attach_fotmob(self, rows: List[Dict[str, Any]], slug: str, fm_id: str, name_keys: set, surname: str) -> Dict[str, str]:
        store = self.load_fm_store(slug)
        used: Dict[str, str] = {}
        if not store:
            return used
        labels = store["stats"]
        for r in rows:
            if not r.get("team_name") or not r.get("opponent_name"):
                continue
            home, away = (r["team_name"], r["opponent_name"]) if r.get("was_home") else (r["opponent_name"], r["team_name"])
            cands = store["index"].get((canon_team(home), canon_team(away))) or []
            if not cands:
                continue
            mid = cands[0][1]
            if len(cands) > 1 and r.get("kickoff_time"):
                try:
                    ko = datetime.fromisoformat(r["kickoff_time"].replace("Z", "+00:00"))
                    mid = min(cands, key=lambda c: abs((c[0] - ko).total_seconds()) if c[0] else 1e12)[1]
                except ValueError:
                    pass
            m = store["matches"].get(mid) or {}
            r["fm_match_id"] = mid
            players = m.get("players") or {}
            pe = players.get(fm_id) if fm_id else None
            if not pe:
                pe = self._match_player_by_name(players, m, bool(r.get("was_home")), name_keys, surname)
            if not pe:
                continue
            vals = {}
            for i, v in (pe.get("v") or {}).items():
                try:
                    label, group = labels[int(i)]
                except (IndexError, ValueError):
                    continue
                vals[label] = v
                used.setdefault(label, group)
            r["fm"] = vals
            r["fm_rating"] = vals.get("FotMob rating")
        return used

    @staticmethod
    def _match_player_by_name(players: Dict[str, Any], match: Dict[str, Any], was_home: bool, name_keys: set, surname: str) -> Optional[Dict[str, Any]]:
        """FotMob and FPL spell names differently (e.g. 'David Raya' vs 'David Raya Martín'): match on name tokens,
        preferring players from the player's own side of the fixture."""
        own_id = match.get("home_id") if was_home else match.get("away_id")
        cands = [p for p in players.values() if own_id is None or str(p.get("t")) == str(own_id)] or list(players.values())
        fpl_tokens = set()
        for k in name_keys:
            fpl_tokens.update(k.split())
        best, best_score = None, 0
        for p in cands:
            n = _norm(p.get("n"))
            if not n:
                continue
            toks = set(n.split())
            if n in name_keys:
                return p
            score = 0
            if toks and toks <= fpl_tokens:
                score = 3
            elif surname and any(t in toks for t in surname.split() if len(t) > 2):
                score = 2
            elif any(k in toks for k in name_keys if " " not in k and len(k) > 3):
                score = 1
            if score > best_score:
                best, best_score = p, score
        return best if best_score >= 2 or (best_score == 1 and own_id is not None) else None

    @staticmethod
    def _ordered_catalog(used: Dict[str, str]) -> List[Dict[str, str]]:
        group_order = ["Top stats", "Attack", "Defense", "Defence", "Duels", "Goalkeeping"]
        items = list(used.items())
        items.sort(key=lambda kv: group_order.index(kv[1]) if kv[1] in group_order else len(group_order))
        return [{"label": k, "group": "Defence" if g == "Defense" else (g or "Other")} for k, g in items]

    @staticmethod
    def extract_match_entry(raw: Dict[str, Any], fixture: Dict[str, Any], label_index: Dict[str, int], stats_list: List[List[str]]) -> Optional[Dict[str, Any]]:
        """Compacts a FotMob matchDetails payload into {meta, players:{pid:{n,t,v:{statIdx:value}}}}."""
        content = (raw or {}).get("content") or {}
        player_stats = content.get("playerStats") or {}
        if isinstance(player_stats, list):
            player_stats = {str(p.get("id")): p for p in player_stats if isinstance(p, dict)}
        if not isinstance(player_stats, dict) or not player_stats:
            return None

        def idx(label: str, group: str) -> int:
            if label not in label_index:
                label_index[label] = len(stats_list)
                stats_list.append([label, group])
            return label_index[label]

        players = {}
        for pid, p in player_stats.items():
            if not isinstance(p, dict):
                continue
            vals: Dict[str, Any] = {}
            for g in p.get("stats") or []:
                group = g.get("title") or ""
                stats = g.get("stats") or {}
                iterable = stats.items() if isinstance(stats, dict) else [(x.get("title"), x) for x in stats if isinstance(x, dict)]
                for label, sdef in iterable:
                    if not label or not isinstance(sdef, dict):
                        continue
                    st = sdef.get("stat") or {}
                    v = st.get("value")
                    if isinstance(v, bool) or not isinstance(v, (int, float)):
                        continue
                    k = str(idx(label, group))
                    if k not in vals:
                        vals[k] = round(v, 2) if isinstance(v, float) else v
                    tot = st.get("total")
                    if st.get("type") == "fractionWithPercentage" and isinstance(tot, (int, float)) and tot > 0:
                        kp = str(idx(f"{label} %", group))
                        vals.setdefault(kp, round(v / tot * 100, 1))
            if vals:
                players[str(pid)] = {"n": p.get("name"), "t": p.get("teamId"), "v": vals}
        if not players:
            return None
        return {"utc": fixture.get("utc"), "home": fixture.get("home"), "away": fixture.get("away"),
                "home_id": fixture.get("home_id"), "away_id": fixture.get("away_id"),
                "score": fixture.get("score"), "players": players}

    def harvest_fotmob_season(self, slug: str, limit: Optional[int] = None, concurrency: int = 6) -> int:
        """Fetches FotMob matchDetails for every finished PL match of a season not yet in the store."""
        if not self._harvest_lock.acquire(blocking=False):
            return 0
        try:
            cur_slug, _ = self.season_slugs()
            fixtures = self._fotmob_fixtures(slug, force=(slug == cur_slug))
            path = self._fm_store_path(slug)
            store = {"season": slug, "stats": [], "matches": {}}
            if os.path.exists(path):
                try:
                    with open(path, "r", encoding="utf-8") as fh:
                        store = json.load(fh)
                except Exception:
                    pass
            todo = [fx for fx in fixtures if fx.get("finished") and fx.get("id") and str(fx["id"]) not in store["matches"]]
            if limit:
                todo = todo[:limit]
            if not todo:
                return 0
            logger.info(f"[FotMob harvest] {slug}: fetching {len(todo)} matches...")
            label_index = {lab: i for i, (lab, _g) in enumerate(store["stats"])}
            added = 0

            def save():
                store["updated_at"] = time.time()
                tmp = path + ".tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump(store, fh, separators=(",", ":"))
                os.replace(tmp, path)

            async def run():
                nonlocal added
                from fotmob import FotMob
                fm = FotMob()
                sem = asyncio.Semaphore(concurrency)

                async def one(fx):
                    nonlocal added
                    async with sem:
                        try:
                            raw = await fm.get_match_details(int(fx["id"]))
                        except Exception as e:
                            logger.info(f"[FotMob harvest] match {fx['id']} failed: {e}")
                            return
                        entry = self.extract_match_entry(raw, fx, label_index, store["stats"])
                        if entry:
                            store["matches"][str(fx["id"])] = entry
                            added += 1
                            if added % 40 == 0:
                                save()
                try:
                    await asyncio.gather(*[one(fx) for fx in todo])
                finally:
                    try:
                        await fm.close()
                    except Exception:
                        pass

            asyncio.run(run())
            if added:
                save()
            logger.info(f"[FotMob harvest] {slug}: stored {added} new matches ({len(store['matches'])} total).")
            return added
        except Exception as e:
            logger.warning(f"[FotMob harvest] {slug} failed: {e}")
            return 0
        finally:
            self._harvest_lock.release()

    def harvest_all(self):
        cur, past = self.season_slugs()
        for s in [cur] + past:
            self.harvest_fotmob_season(s)

    def start_background_harvest(self, interval: int = 6 * 3600, initial_delay: int = 90):
        def loop():
            time.sleep(initial_delay)
            while True:
                try:
                    self.harvest_all()
                except Exception as e:
                    logger.warning(f"[FotMob harvest] loop error: {e}")
                time.sleep(interval)
        threading.Thread(target=loop, daemon=True, name="FotMobMatchHarvest").start()

    # ------------------------------------------------------------------ FotMob per-match stats (single fixture, on demand)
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

    def _fotmob_fixtures(self, slug: str, force: bool = False) -> List[Dict[str, Any]]:
        cur_slug, _ = self.season_slugs()
        ttl = 0 if force else (3 * 3600 if slug == cur_slug else 30 * 86400)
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
    # python python/player_profile_engine.py            -> rebuild FPL gameweek archives
    # python python/player_profile_engine.py --fotmob   -> harvest FotMob per-match player stats (incremental)
    import sys
    logging.basicConfig(level=logging.INFO)
    ppe = PlayerProfileEngine(engine=None)
    cur, past = ppe.season_slugs()
    if "--fotmob" in sys.argv:
        for s in [cur] + past:
            n = ppe.harvest_fotmob_season(s)
            print(f"{s}: +{n} matches")
    else:
        for s in past + [cur]:
            ppe.get_archive(s, max_age=0 if s == cur else None)
