#!/usr/bin/env python3
"""
Search Perimeter Engine v2 -- Nidaa Aman (Alert platform, Algeria)

What it does
------------
Given a missing child's age, the time elapsed and an epicentre, the engine:

  1. Estimates how far the child can have travelled (age/mode/speed based) and
     builds the search perimeter (a true geodesic-correct disc).
  2. Clips every road to the perimeter and reports the roads inside it.
  3. Finds BOUNDARY CROSSINGS: the exact points where roads leave/enter the
     perimeter (the "exit roads" teams must cover first).
  4. Builds a junction graph and finds the roads that connect to the main
     (public-tier) network, with the network distance to it.
  5. Splits the covered road network into balanced search sectors (equal road
     length per sector), so teams get comparable workloads.
  6. Optionally forecasts how the perimeter grows over time (timeline).

The engine is pure Python (stdlib only) and has no global state: the same input
always gives the same output. Node.js can spawn it as a CLI today and wrap it in
an HTTP service later.

Coordinate conventions
----------------------
* Internal / legacy API fields: [lat, lon]
* GeoJSON fields (``*_geojson``): [lon, lat]  (what MapLibre expects)

CLI examples
------------
  python search_perimeter_engine.py --age 6 --minutes 45 --lat 36.7538 --lon 3.0588
  python search_perimeter_engine.py --age 6 --lat 34.88 --lon -1.31 --roads roads.json --forecast 15,30,60
  python search_perimeter_engine.py --age 9 --lat 36.75 --lon 3.05 --radius 5 --roads - --pretty
  cat roads.geojson | python search_perimeter_engine.py --age 9 --roads - --pretty
"""

from __future__ import annotations

import argparse
import bisect
import heapq
import json
import math
import sys
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

SCHEMA_VERSION = "2.0"

# --------------------------------------------------------------------------- #
# Policy constants (tune here -- nothing else in the file needs to change)
# --------------------------------------------------------------------------- #
EARTH_RADIUS_KM = 6371.0
KM_PER_DEG = EARTH_RADIUS_KM * math.pi / 180.0          # ~111.195 km per degree

# Child walking speed by age band (metres / minute). First matching band wins.
AGE_SPEED_M_PER_MIN = ((3, 40.0), (6, 55.0), (10, 70.0), (14, 80.0), (200, 85.0))
# Default speed per transport mode (metres / minute). "foot" uses the age table.
MODE_SPEED_M_PER_MIN = {"bicycle": 250.0, "vehicle": 500.0}
VALID_MODES = ("foot", "bicycle", "vehicle")

SAFETY_MARGIN = 0.25         # radius = travelled * (1 + margin) + uncertainty + base
LOCATION_UNCERTAINTY_KM = 0.2
BASE_KM = 0.0                # extra fixed buffer; the legacy engine effectively used 2.0
MIN_RADIUS_KM = 0.5
HARD_CAP_KM = 50.0

VALID_TIERS = ("public", "branch", "residential")
MAIN_TIER = "public"
LEAD_TO_MAIN_KM = 2.0        # max network distance still considered "leads to main"
SEGMENT_LENGTH_KM = 0.5      # size of one road piece used for sector balancing
TEAM_WORKLOAD_KM = 10.0      # target road length per search sector / team
MAX_SECTORS = 24

# OSM highway -> platform tier
HIGHWAY_TIER = {
    "motorway": "public", "motorway_link": "public", "trunk": "public", "trunk_link": "public",
    "primary": "public", "primary_link": "public", "secondary": "public", "secondary_link": "public",
    "tertiary": "branch", "tertiary_link": "branch", "unclassified": "branch",
    "residential": "residential", "living_street": "residential", "service": "residential",
}

DEFAULT_EPICENTRE = {"lat": 36.7538, "lon": 3.0588}      # Algiers (demo default only)

LatLon = Tuple[float, float]


# --------------------------------------------------------------------------- #
# Geometry
# --------------------------------------------------------------------------- #
def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in km."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dlat, dlon = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlon / 2) ** 2
    return EARTH_RADIUS_KM * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


@dataclass(frozen=True)
class LocalFrame:
    """Flat km-based frame centred on the epicentre (accurate for <= ~50 km)."""
    lat0: float
    lon0: float

    @property
    def _kx(self) -> float:
        return KM_PER_DEG * math.cos(math.radians(self.lat0))

    def to_xy(self, lat: float, lon: float) -> Tuple[float, float]:
        return ((lon - self.lon0) * self._kx, (lat - self.lat0) * KM_PER_DEG)

    def to_latlon(self, x: float, y: float) -> LatLon:
        return (self.lat0 + y / KM_PER_DEG, self.lon0 + x / self._kx)


def bearing_deg(x: float, y: float) -> float:
    """Compass bearing (0 = north, clockwise) of vector (x east, y north)."""
    return math.degrees(math.atan2(x, y)) % 360.0


def circle_polygon(frame: LocalFrame, radius_km: float, sides: int = 72) -> List[LatLon]:
    """Closed ring of [lat, lon] points approximating the perimeter circle."""
    ring = [frame.to_latlon(radius_km * math.sin(2 * math.pi * i / sides),
                            radius_km * math.cos(2 * math.pi * i / sides)) for i in range(sides)]
    ring.append(ring[0])
    return ring


def clip_segment_to_circle(p: Tuple[float, float], q: Tuple[float, float], r: float
                           ) -> Tuple[Optional[Tuple[float, float]], List[float]]:
    """
    Intersect segment p->q with the circle |xy| <= r (centre at origin).

    Returns (inside_range, crossings):
      inside_range -- (t_in, t_out) parameter interval inside the circle, or None
      crossings    -- parameters t in (0, 1) where the segment crosses the boundary
    """
    dx, dy = q[0] - p[0], q[1] - p[1]
    a = dx * dx + dy * dy
    if a == 0.0:
        return ((0.0, 0.0), []) if p[0] ** 2 + p[1] ** 2 <= r * r else (None, [])
    b = 2.0 * (p[0] * dx + p[1] * dy)
    c = p[0] ** 2 + p[1] ** 2 - r * r
    disc = b * b - 4.0 * a * c
    if disc <= 0.0:
        return None, []
    sq = math.sqrt(disc)
    t1, t2 = (-b - sq) / (2 * a), (-b + sq) / (2 * a)
    lo, hi = max(0.0, t1), min(1.0, t2)
    if lo >= hi:
        return None, []
    return (lo, hi), [t for t in (t1, t2) if 0.0 < t < 1.0]


# --------------------------------------------------------------------------- #
# Radius / perimeter
# --------------------------------------------------------------------------- #
def default_speed_m_per_min(age_years: float, mode: str = "foot") -> float:
    if mode in MODE_SPEED_M_PER_MIN:
        return MODE_SPEED_M_PER_MIN[mode]
    for max_age, speed in AGE_SPEED_M_PER_MIN:
        if age_years < max_age:
            return speed
    return AGE_SPEED_M_PER_MIN[-1][1]


@dataclass
class RadiusEstimate:
    radius_km: float            # outer (conservative) search radius
    likely_km: float            # distance actually coverable at the given speed
    speed_m_per_min: float
    minutes_elapsed: float
    transport_mode: str
    capped: bool                # True when HARD_CAP_KM clipped the result


def compute_radius(age_years: float, minutes_elapsed: float = 30.0,
                   speed_m_per_min: Optional[float] = None, transport_mode: str = "foot",
                   margin: float = SAFETY_MARGIN, uncertainty_km: float = LOCATION_UNCERTAINTY_KM,
                   base_km: float = BASE_KM, min_km: float = MIN_RADIUS_KM,
                   hard_cap_km: float = HARD_CAP_KM) -> RadiusEstimate:
    """
    radius = base + travelled * (1 + margin) + location_uncertainty, clamped to [min, cap]
    travelled = speed * minutes   (speed defaults from age and transport mode)
    """
    if transport_mode not in VALID_MODES:
        raise ValueError(f"transport_mode must be one of {VALID_MODES}")
    if age_years < 0 or minutes_elapsed < 0:
        raise ValueError("age and minutes_elapsed must be >= 0")
    speed = float(speed_m_per_min) if speed_m_per_min else default_speed_m_per_min(age_years, transport_mode)
    if speed <= 0:
        raise ValueError("speed must be > 0")
    travelled = speed * minutes_elapsed / 1000.0
    raw = base_km + travelled * (1.0 + margin) + uncertainty_km
    radius = max(min_km, min(hard_cap_km, raw))
    return RadiusEstimate(round(radius, 4), round(min(travelled, hard_cap_km), 4), speed,
                          minutes_elapsed, transport_mode, raw > hard_cap_km)


# --------------------------------------------------------------------------- #
# Road input (accepts legacy segment lists, polylines and GeoJSON)
# --------------------------------------------------------------------------- #
@dataclass
class Road:
    id: str
    tier: str
    road_class: str
    name: str
    parts: List[List[LatLon]]       # each part is a polyline of (lat, lon)


def _valid_point(lat: float, lon: float) -> bool:
    return -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _parts_from_geometry(geom: Any) -> List[List[LatLon]]:
    """Normalise the supported geometry shapes into polylines of (lat, lon)."""
    parts: List[List[LatLon]] = []
    if isinstance(geom, dict):                                    # GeoJSON, [lon, lat]
        kind, coords = geom.get("type"), geom.get("coordinates") or []
        lines = [coords] if kind == "LineString" else coords if kind == "MultiLineString" else []
        for line in lines:
            parts.append([(float(c[1]), float(c[0])) for c in line if len(c) >= 2])
    elif isinstance(geom, (list, tuple)) and geom:
        first = geom[0]
        if isinstance(first, (list, tuple)) and len(first) >= 2 and _is_number(first[0]):
            parts.append([(float(c[0]), float(c[1])) for c in geom])        # polyline [lat, lon]
        elif isinstance(first, (list, tuple)):                              # legacy: list of segments
            for seg in geom:
                if isinstance(seg, (list, tuple)) and len(seg) >= 2:
                    parts.append([(float(c[0]), float(c[1])) for c in seg])
    return [p for p in parts if len(p) >= 2 and all(_valid_point(a, b) for a, b in p)]


def _tier_for(props: Dict[str, Any]) -> str:
    tier = props.get("tier") or props.get("roadTier")
    if tier in VALID_TIERS:
        return tier
    return HIGHWAY_TIER.get(str(props.get("road_class") or props.get("roadClass")
                                or props.get("highway") or ""), "branch")


def parse_roads(payload: Any) -> Tuple[List[Road], List[str]]:
    """Accepts a list of roads, {"roads": [...]}, or a GeoJSON FeatureCollection."""
    warnings: List[str] = []
    if isinstance(payload, dict):
        payload = payload.get("roads") or payload.get("features") or []
    if not isinstance(payload, list):
        return [], ["roads payload is not a list/FeatureCollection"]
    roads: List[Road] = []
    for idx, item in enumerate(payload):
        if not isinstance(item, dict):
            warnings.append(f"road #{idx}: not an object, skipped")
            continue
        props = item.get("properties") if item.get("type") == "Feature" else item
        props = props or {}
        try:
            parts = _parts_from_geometry(item.get("geometry"))
        except (TypeError, ValueError, IndexError):
            parts = []
        if not parts:
            warnings.append(f"road #{idx}: no valid geometry, skipped")
            continue
        roads.append(Road(
            id=str(props.get("id") or props.get("roadId") or item.get("id") or f"road-{idx}"),
            tier=_tier_for(props),
            road_class=str(props.get("road_class") or props.get("roadClass") or props.get("highway") or ""),
            name=str(props.get("name") or ""),
            parts=parts,
        ))
    return roads, warnings


# --------------------------------------------------------------------------- #
# Road analysis
# --------------------------------------------------------------------------- #
def _node_key(lat: float, lon: float) -> Tuple[float, float]:
    return (round(lat, 5), round(lon, 5))          # ~1 m snapping so shared vertices join


@dataclass
class _RoadStats:
    inside_km: float = 0.0
    crossings: List[Tuple[float, float]] = field(default_factory=list)   # xy
    nodes: set = field(default_factory=set)


def analyze_roads(frame: LocalFrame, radius_km: float, roads: Sequence[Road],
                  segment_km: float = SEGMENT_LENGTH_KM, lead_km: float = LEAD_TO_MAIN_KM,
                  main_tier: str = MAIN_TIER, sectors: Optional[int] = None) -> Dict[str, Any]:
    stats: Dict[str, _RoadStats] = {}
    tiers: Dict[str, str] = {}
    adjacency: Dict[Tuple[float, float], List[Tuple[Tuple[float, float], float]]] = {}
    node_roads: Dict[Tuple[float, float], set] = {}
    pieces: List[Tuple[float, float, str]] = []         # (bearing, length_km, road_id)

    for road in roads:
        st = stats.setdefault(road.id, _RoadStats())
        tiers[road.id] = road.tier
        for part in road.parts:
            xy = [frame.to_xy(a, b) for a, b in part]
            for i in range(len(part) - 1):
                p, q = xy[i], xy[i + 1]
                inside, ts = clip_segment_to_circle(p, q, radius_km)
                for t in ts:
                    st.crossings.append((p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])))
                if inside is None:
                    continue
                seg_len = math.hypot(q[0] - p[0], q[1] - p[1])
                inside_len = (inside[1] - inside[0]) * seg_len
                if inside_len <= 0:
                    continue
                st.inside_km += inside_len
                # graph edge between the original vertices
                ka, kb = _node_key(*part[i]), _node_key(*part[i + 1])
                if ka != kb:
                    adjacency.setdefault(ka, []).append((kb, seg_len))
                    adjacency.setdefault(kb, []).append((ka, seg_len))
                for k in (ka, kb):
                    node_roads.setdefault(k, set()).add(road.id)
                    st.nodes.add(k)
                # balanced-sector pieces
                n = max(1, math.ceil(inside_len / segment_km))
                for j in range(n):
                    t = inside[0] + (inside[1] - inside[0]) * (j + 0.5) / n
                    mx, my = p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])
                    pieces.append((bearing_deg(mx, my), inside_len / n, road.id))

    hit_ids = [rid for rid, s in stats.items() if s.inside_km > 0]

    # --- network distance to the main tier (multi-source Dijkstra) ---------- #
    dist: Dict[Tuple[float, float], float] = {}
    heap: List[Tuple[float, Tuple[float, float]]] = []
    for node, rids in node_roads.items():
        if any(tiers[r] == main_tier for r in rids):
            dist[node] = 0.0
            heap.append((0.0, node))
    heapq.heapify(heap)
    while heap:
        d, node = heapq.heappop(heap)
        if d > dist.get(node, math.inf):
            continue
        for nxt, w in adjacency.get(node, ()):
            nd = d + w
            if nd < dist.get(nxt, math.inf):
                dist[nxt] = nd
                heapq.heappush(heap, (nd, nxt))

    def dist_to_main(rid: str) -> Optional[float]:
        if tiers[rid] == main_tier:
            return 0.0
        best = min((dist.get(n, math.inf) for n in stats[rid].nodes), default=math.inf)
        return None if best == math.inf else best

    # --- junctions between main roads and other roads ------------------------ #
    junctions = []
    for node, rids in node_roads.items():
        mains = sorted(r for r in rids if tiers[r] == main_tier)
        others = sorted(r for r in rids if tiers[r] != main_tier)
        if mains and others:
            junctions.append({"lat": node[0], "lon": node[1],
                              "main_roads": mains, "connecting_roads": others})

    # --- sectors balanced by road length ------------------------------------- #
    total_km = sum(stats[r].inside_km for r in hit_ids)
    k = sectors or min(MAX_SECTORS, max(1, math.ceil(total_km / TEAM_WORKLOAD_KM)))
    k = max(1, min(k, len(pieces) or 1))
    pieces.sort()
    sector_of: List[int] = []
    running = 0.0
    for brg, length, rid in pieces:
        sector_of.append(min(k - 1, int((running + length / 2) / total_km * k)) if total_km else 0)
        running += length
    present = sorted(set(sector_of))
    remap = {old: new for new, old in enumerate(present)}
    cuts: List[float] = []
    sector_rows: List[Dict[str, Any]] = []
    for new, old in enumerate(present):
        members = [pc for pc, s in zip(pieces, sector_of) if s == old]
        cuts.append(members[0][0])
        by_tier: Dict[str, float] = {}
        for _, length, rid in members:
            by_tier[tiers[rid]] = by_tier.get(tiers[rid], 0.0) + length
        sector_rows.append({
            "sector": new, "bearing_from": round(members[0][0], 1), "bearing_to": round(members[-1][0], 1),
            "road_length_km": round(sum(m[1] for m in members), 3),
            "road_count": len({m[2] for m in members}),
            "road_ids": sorted({m[2] for m in members}),
            "length_by_tier_km": {t: round(v, 3) for t, v in by_tier.items()},
        })

    def sector_for(brg: float) -> int:
        if not cuts:
            return 0
        i = bisect.bisect_right(cuts, brg) - 1
        return i if i >= 0 else len(cuts) - 1

    # --- boundary crossings ("exit roads") ----------------------------------- #
    exits = []
    for rid in hit_ids:
        for x, y in stats[rid].crossings:
            lat, lon = frame.to_latlon(x, y)
            brg = bearing_deg(x, y)
            exits.append({"road_id": rid, "tier": tiers[rid], "lat": round(lat, 6), "lon": round(lon, 6),
                          "bearing": round(brg, 1), "sector": sector_for(brg)})
    exits.sort(key=lambda e: (e["tier"] != main_tier, e["bearing"]))

    # --- per-road report ------------------------------------------------------ #
    meta = {r.id: r for r in roads}
    tier_rank = {t: i for i, t in enumerate(VALID_TIERS)}
    report = []
    for rid in hit_ids:
        d = dist_to_main(rid)
        report.append({
            "id": rid, "name": meta[rid].name, "tier": tiers[rid], "road_class": meta[rid].road_class,
            "length_km": round(stats[rid].inside_km, 4),
            "crosses_boundary": bool(stats[rid].crossings),
            "distance_to_main_km": None if d is None else round(d, 4),
            "leads_to_main": d is not None and d <= lead_km,
        })
    report.sort(key=lambda r: (tier_rank[r["tier"]], -r["length_km"]))
    leading = [r for r in report if r["leads_to_main"] and r["tier"] != main_tier]

    return {
        "intersecting_road_count": len(report),
        "intersecting_roads": report,
        "total_road_length_km": round(total_km, 4),
        "leading_roads_to_main": leading,
        "main_road_junctions": junctions,
        "boundary_crossings": exits,
        "search_sectors": sector_rows,
        "geographic_segments": divide_geographic_area(total_km, segment_km),   # legacy field
    }


def divide_geographic_area(total_road_length_km: float, segment_length_km: float = SEGMENT_LENGTH_KM) -> int:
    """Legacy metric kept for the Node.js consumer: total road length / segment length."""
    if not math.isfinite(total_road_length_km) or total_road_length_km <= 0:
        return 1
    return max(1, int(total_road_length_km // segment_length_km))


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #
def _ring_geojson(ring: Iterable[LatLon]) -> Dict[str, Any]:
    return {"type": "Polygon", "coordinates": [[[lon, lat] for lat, lon in ring]]}


def _validate_epicentre(epicentre: Optional[Dict[str, float]]) -> Dict[str, float]:
    ep = epicentre or DEFAULT_EPICENTRE
    lat, lon = float(ep["lat"]), float(ep["lon"])      # 0.0 is a valid coordinate
    if not _valid_point(lat, lon):
        raise ValueError("epicentre lat/lon out of range")
    return {"lat": lat, "lon": lon}


def run_engine(age_years: float, minutes_elapsed: float = 30.0,
               epicentre: Optional[Dict[str, float]] = None, roads_payload: Any = None,
               speed_m_per_min: Optional[float] = None, transport_mode: str = "foot",
               forecast_minutes: Sequence[float] = (), sectors: Optional[int] = None,
               target_radius_km: Optional[float] = None,
               **radius_options: Any) -> Dict[str, Any]:
    """
    Full pipeline.

    ``radius_options`` are forwarded to compute_radius (margin, base_km, ...).
    ``target_radius_km`` overrides the age/speed estimate so the perimeter can
    match an operator-provided search radius (the alert's ``radiusKm``).  The
    estimate is still returned as ``estimated_radius_km`` for transparency, and
    the growth timeline is scaled around the override instead of ignoring it.
    """
    ep = _validate_epicentre(epicentre)
    frame = LocalFrame(ep["lat"], ep["lon"])
    roads, warnings = parse_roads(roads_payload) if roads_payload else ([], [])

    est = compute_radius(age_years, minutes_elapsed, speed_m_per_min, transport_mode, **radius_options)
    estimated_radius_km = est.radius_km
    if target_radius_km is not None:
        target_radius_km = float(target_radius_km)
        if not math.isfinite(target_radius_km) or target_radius_km <= 0:
            raise ValueError("target radius must be a finite number > 0")
        radius_km = max(MIN_RADIUS_KM, min(HARD_CAP_KM, target_radius_km))
        radius_capped = target_radius_km > HARD_CAP_KM
        radius_source = "target"
    else:
        radius_km = est.radius_km
        radius_capped = est.capped
        radius_source = "estimated"

    ring = circle_polygon(frame, radius_km)
    analysis = analyze_roads(frame, radius_km, roads, sectors=sectors)
    if radius_capped:
        warnings.append(f"radius capped at {HARD_CAP_KM} km")
    if roads_payload and not roads:
        warnings.append("no usable roads supplied; road analysis is empty")

    # Keep the forecast proportional to the selected perimeter instead of
    # silently snapping back to the age estimate.
    scale = radius_km / estimated_radius_km if estimated_radius_km > 0 else 1.0
    timeline = []
    for m in sorted(set(float(x) for x in forecast_minutes)):
        e = compute_radius(age_years, m, speed_m_per_min, transport_mode, **radius_options)
        t_radius = max(MIN_RADIUS_KM, min(HARD_CAP_KM, e.radius_km * scale))
        a = analyze_roads(frame, t_radius, roads)
        timeline.append({"minutes_elapsed": m, "radius_km": round(t_radius, 4),
                         "perimeter_geojson": _ring_geojson(circle_polygon(frame, t_radius)),
                         "intersecting_road_count": a["intersecting_road_count"],
                         "total_road_length_km": a["total_road_length_km"],
                         "boundary_crossing_count": len(a["boundary_crossings"])})

    return {
        "engine": "python_search_perimeter_engine", "schema_version": SCHEMA_VERSION,
        "inputs": {"age_years": age_years, "minutes_elapsed": minutes_elapsed,
                   "speed_m_per_min": est.speed_m_per_min, "transport_mode": transport_mode,
                   "epicentre": ep},
        "radius_km": radius_km, "estimated_radius_km": estimated_radius_km,
        "likely_radius_km": est.likely_km, "radius_source": radius_source,
        "radius_capped": radius_capped,
        "epicentre": ep,
        "perimeter": ring,                                 # legacy [lat, lon]
        "perimeter_geojson": _ring_geojson(ring),          # [lon, lat] for MapLibre
        **analysis,
        "timeline": timeline,
        "warnings": warnings,
        "value_added": True,
    }


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _load_roads(path: Optional[str]) -> Any:
    if not path:
        return None
    if path == "-":
        return json.load(sys.stdin)
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Search perimeter engine v2")
    ap.add_argument("--age", type=float, default=6.0)
    ap.add_argument("--minutes", type=float, default=30.0)
    ap.add_argument("--speed", type=float, default=None, help="m/min; default from age + mode")
    ap.add_argument("--mode", choices=VALID_MODES, default="foot")
    ap.add_argument("--lat", type=float, default=DEFAULT_EPICENTRE["lat"])
    ap.add_argument("--lon", type=float, default=DEFAULT_EPICENTRE["lon"])
    ap.add_argument("--roads", default=None, help="JSON/GeoJSON file, or '-' for stdin")
    ap.add_argument("--forecast", default="", help="comma list of minutes, e.g. 15,30,60")
    ap.add_argument("--sectors", type=int, default=None)
    ap.add_argument("--radius", type=float, default=None,
                    help="override the estimated radius in km (e.g. the alert's radiusKm)")
    ap.add_argument("--margin", type=float, default=SAFETY_MARGIN)
    ap.add_argument("--base-km", type=float, default=BASE_KM)
    ap.add_argument("--output", default=None)
    ap.add_argument("--pretty", action="store_true")
    args = ap.parse_args(argv)

    try:
        forecast = [float(x) for x in args.forecast.split(",") if x.strip()]
        result = run_engine(args.age, args.minutes, {"lat": args.lat, "lon": args.lon},
                            _load_roads(args.roads), args.speed, args.mode, forecast, args.sectors,
                            margin=args.margin, base_km=args.base_km,
                            target_radius_km=args.radius)
    except (ValueError, KeyError, OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"engine": "python_search_perimeter_engine", "error": str(exc)}), file=sys.stderr)
        return 2

    text = json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())