#!/usr/bin/env python3
"""
Python engine for the interactive search perimeter layer (Nidaa Aman / Alert).

Purpose
-------
This module implements the *search perimeter* computation layer in Python as an
external engine for the Node.js platform (which owns the MapLibre UI + REST API).

Capabilities implemented here:
1. Search perimeter calculation from the missing child's age and the average
   walking speed (m/min), refreshed over time (temporal updates).
2. Road tracking for every road that intersects the search perimeter.
3. Geographic division of the area based on the total road network length
   divided by the number of segments.
4. Extraction of roads intersecting the perimeter + roads leading to the main road.
5. Value-add filtering / aggregation before results are consumed by the ops system.

The heavy / complex parts of the perimeter logic are isolated inside this engine
(class + pure functions) so the rest of the platform can call the engine as an
external process (CLI / later HTTP service) and keep the interactive map layer fast.

Author: Alert platform (Algeria) - perimeter / geofence domain.
"""

from __future__ import annotations

import argparse
import json
import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

# ---------------------------------------------------------------------------
# Constants (kept aligned with the platform policy layer)
# ---------------------------------------------------------------------------
EARTH_RADIUS_KM = 6371.0

WALK_SPEED_DEFAULT_M_PER_MIN = 70.0
BASE_PERIMETER_KM = 2.0
BASE_CORRIDOR_KM = {"foot": 0.04, "vehicle": 0.09, "drone": 0.14}
CORRIDOR_FACTOR = 2.0
HARD_CAP_KM = 50.0
MIN_RADIUS_KM = 0.5
TERRAIN_WIDTH_FACTOR = {"urban": 0.75, "roads": 1.0, "open": 1.4, "rough": 0.65}
VALID_TIERS = ("public", "branch", "residential")
DEFAULT_SEGMENT_LENGTH_KM = 0.5
DEFAULT_MAIN_TIER = "public"
LEAD_TO_MAIN_KM = 2.0

# Temporal refresh key: perimeter is recomputed when age / elapsed time change.
TEMPORAL_CACHE: Dict[Tuple[float, float, float], Dict[str, Any]] = {}


# ---------------------------------------------------------------------------
# Geometry helpers (pure python, no external deps)
# ---------------------------------------------------------------------------
def to_rad(deg: float) -> float:
    return (float(deg) * math.pi) / 180.0


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometers."""
    dlat = to_rad(lat2 - lat1)
    dlon = to_rad(lon2 - lon1)
    a = (
        math.sin(dlat / 2.0) ** 2
        + math.cos(to_rad(lat1)) * math.cos(to_rad(lat2)) * math.sin(dlon / 2.0) ** 2
    )
    return EARTH_RADIUS_KM * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def point_in_ring(lat: float, lon: float, ring: Sequence[Sequence[float]]) -> bool:
    """Ray-casting point-in-polygon test. Ring points are [lat, lon]."""
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = float(ring[i][0]), float(ring[i][1])
        xj, yj = float(ring[j][0]), float(ring[j][1])
        if (yi > lon) != (yj > lon):
            xinters = (xj - xi) * (lon - yi) / (yj - yi) + xi
            if lon < xinters:
                inside = not inside
        j = i
    return inside


def segments_intersect(
    ax: float, ay: float, bx: float, by: float,
    cx: float, cy: float, dx: float, dy: float,
) -> bool:
    """Proper/improper segment intersection test."""
    def cross(ox, oy, dx_, dy_, px, py):
        return (dx_ - ox) * (py - oy) - (dy_ - oy) * (px - ox)

    o1 = cross(ax, ay, bx - ax, by - ay, cx, cy)
    o2 = cross(ax, ay, bx - ax, by - ay, dx, dy)
    o3 = cross(cx, cy, dx - cx, dy - cy, ax, ay)
    o4 = cross(cx, cy, dx - cx, dy - cy, bx, by)
    if o1 * o2 < 0 and o3 * o4 < 0:
        return True
    # collinear / endpoint touching
    def on_segment(px, py, qx, qy, rx, ry):
        return min(px, qx) <= rx <= max(px, qx) and min(py, qy) <= ry <= max(py, qy)

    if o1 == 0 and on_segment(ax, ay, cx, cy, bx, by): return True
    if o2 == 0 and on_segment(ax, ay, dx, dy, bx, by): return True
    if o3 == 0 and on_segment(cx, cy, ax, ay, dx, dy): return True
    if o4 == 0 and on_segment(cx, cy, bx, by, dx, dy): return True
    return False


def segment_intersects_ring(
    lat1: float, lon1: float, lat2: float, lon2: float,
    ring: Sequence[Sequence[float]],
) -> bool:
    """True when segment [a,b] intersects or lies inside the polygon ring."""
    a_inside = point_in_ring(lat1, lon1, ring)
    b_inside = point_in_ring(lat2, lon2, ring)
    if a_inside or b_inside:
        return True
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = float(ring[i][0]), float(ring[i][1])
        xj, yj = float(ring[j][0]), float(ring[j][1])
        if segments_intersect(lat1, lon1, lat2, lon2, xi, yi, xj, yj):
            return True
        j = i
    return False


def buffer_polygon(
    center_lat: float, center_lon: float, radius_km: float, sides: int = 64
) -> List[List[float]]:
    """Approximate Euclidean/disc buffer in lat/lon space (local projection approx)."""
    ring: List[List[float]] = []
    for i in range(sides):
        ang = 2.0 * math.pi * i / sides
        dlat = (radius_km / 111.32) * math.cos(to_rad(center_lat)) * math.cos(ang)
        dlon = (radius_km / (111.32 * math.cos(to_rad(center_lat)))) * math.sin(ang)
        ring.append([center_lat + dlat, center_lon + dlon])
    ring.append(list(ring[0]))
    return ring


# ---------------------------------------------------------------------------
# Perimeter / radius computation
# ---------------------------------------------------------------------------
def compute_radius_km(
    age_years: float,
    avg_speed_m_per_min: float,
    minutes_elapsed: float = 30.0,
    transport_mode: str = "foot",
    hard_cap_km: float = HARD_CAP_KM,
    min_km: float = MIN_RADIUS_KM,
) -> float:
    """Compute the search perimeter radius from age + average walking speed (m/min)."""
    mode = transport_mode if transport_mode in BASE_CORRIDOR_KM else "foot"
    walked_km = (float(avg_speed_m_per_min) * float(minutes_elapsed)) / 1000.0
    # Mild age-based policy scaling on top of the walking-driven corridor length.
    age_factor = 1.0 + 0.25 * min(1.0, float(age_years) / 18.0)
    radius = (BASE_PERIMETER_KM + walked_km * CORRIDOR_FACTOR) * age_factor
    return max(float(min_km), min(float(hard_cap_km), radius))


def temporal_key(age_years: float, minutes_elapsed: float) -> Tuple[float, float, float]:
    """Cache key so the perimeter is refreshed only when age / elapsed time change."""
    return (round(float(age_years), 2), round(float(minutes_elapsed), 2), WALK_SPEED_DEFAULT_M_PER_MIN)


def build_perimeter(
    center_lat: float, center_lon: float, radius_km: float, sides: int = 64
) -> List[List[float]]:
    return buffer_polygon(float(center_lat), float(center_lon), float(radius_km), sides)


# ---------------------------------------------------------------------------
# Road tracking + division
# ---------------------------------------------------------------------------
def _road_length_km(road: Dict[str, Any]) -> float:
    total = 0.0
    geometry = road.get("geometry") or []
    if not isinstance(geometry, list):
        return 0.0
    for seg in geometry:
        if not isinstance(seg, (list, tuple)) or len(seg) < 2:
            continue
        lat1, lon1 = float(seg[0][0]), float(seg[0][1])
        lat2, lon2 = float(seg[1][0]), float(seg[1][1])
        total += haversine_km(lat1, lon1, lat2, lon2)
    return total


def find_roads_intersecting_perimeter(
    perimeter: Sequence[Sequence[float]], roads: List[Dict[str, Any]]
) -> Dict[str, Any]:
    """Return value-added info: roads intersecting the perimeter + total length."""
    intersecting: List[Dict[str, Any]] = []
    total_length_km = 0.0
    for road in roads or []:
        tier = road.get("tier") or road.get("roadTier") or "public"
        if tier not in VALID_TIERS:
            continue
        geometry = road.get("geometry") or []
        hit = False
        for seg in geometry:
            if not isinstance(seg, (list, tuple)) or len(seg) < 2:
                continue
            if segment_intersects_ring(
                float(seg[0][0]), float(seg[0][1]), float(seg[1][0]), float(seg[1][1]), perimeter
            ):
                hit = True
                break
        if not hit:
            continue
        length_km = _road_length_km(road)
        if length_km <= 0:
            continue
        total_length_km += length_km
        intersecting.append({
            "id": road.get("id") or road.get("roadId") or "UNKNOWN",
            "tier": tier,
            "road_class": road.get("road_class") or road.get("roadClass") or "",
            "length_km": round(length_km, 4),
        })
    return {
        "perimeter": perimeter,
        "intersecting_road_count": len(intersecting),
        "intersecting_roads": intersecting,
        "total_road_length_km": round(total_length_km, 4),
    }


def roads_leading_to_main_road(
    perimeter_info: Dict[str, Any], roads: List[Dict[str, Any]], main_tier: str = DEFAULT_MAIN_TIER
) -> List[Dict[str, Any]]:
    """Keep only roads that lead toward the main road (public tier) inside the perimeter."""
    result: List[Dict[str, Any]] = []
    for road in perimeter_info.get("intersecting_roads") or []:
        if str(road.get("tier")) == str(main_tier):
            result.append(road)
    return result


def divide_geographic_area(total_road_length_km: float, segment_length_km: float = DEFAULT_SEGMENT_LENGTH_KM) -> int:
    """Geographic division: total road length / number of segments."""
    if not math.isfinite(total_road_length_km) or total_road_length_km <= 0:
        return 1
    segments = max(1, int(math.floor(float(total_road_length_km) / float(segment_length_km))))
    return segments


# ---------------------------------------------------------------------------
# Orchestration (external engine entrypoint)
# ---------------------------------------------------------------------------
class SearchPerimeterEngine:
    """External perimeter engine: age/speed based perimeter + temporal refresh."""

    def __init__(self) -> None:
        self._cache: Dict[Tuple[float, float, float], Dict[str, Any]] = dict(TEMPORAL_CACHE)

    def compute(self, age_years: float, avg_speed_m_per_min: float, minutes_elapsed: float = 30.0,
                epicentre: Optional[Dict[str, float]] = None, transport_mode: str = "foot") -> Dict[str, Any]:
        key = temporal_key(age_years, minutes_elapsed)
        cached = self._cache.get(key)
        if cached:
            return cached
        radius_km = compute_radius_km(age_years, avg_speed_m_per_min, minutes_elapsed, transport_mode)
        center_lat = float((epicentre or {}).get("lat") or 36.7538)
        center_lon = float((epicentre or {}).get("lon") or 3.0588)
        perimeter = build_perimeter(center_lat, center_lon, radius_km)
        info = find_roads_intersecting_perimeter(perimeter, [])
        info["radius_km"] = radius_km
        info["age_years"] = float(age_years)
        info["avg_speed_m_per_min"] = float(avg_speed_m_per_min)
        info["minutes_elapsed"] = float(minutes_elapsed)
        info["transport_mode"] = transport_mode
        info["epicentre"] = {"lat": center_lat, "lon": center_lon}
        info["terrain"] = "urban"
        self._cache[key] = info
        return info

    def perimeter_for(self, age_years: float, avg_speed_m_per_min: float, epicentre: Dict[str, float],
                      minutes_elapsed: float = 30.0, transport_mode: str = "foot") -> Dict[str, Any]:
        radius_km = compute_radius_km(age_years, avg_speed_m_per_min, minutes_elapsed, transport_mode)
        perimeter = build_perimeter(float(epicentre.get("lat", 0.0)), float(epicentre.get("lon", 0.0)), radius_km)
        return {
            "radius_km": radius_km,
            "perimeter": perimeter,
            "epicentre": epicentre,
            "age_years": float(age_years),
            "avg_speed_m_per_min": float(avg_speed_m_per_min),
            "minutes_elapsed": float(minutes_elapsed),
            "transport_mode": transport_mode,
        }


def run_engine(
    age_years: float,
    avg_speed_m_per_min: float,
    minutes_elapsed: float = 30.0,
    epicentre: Optional[Dict[str, float]] = None,
    roads: Optional[List[Dict[str, Any]]] = None,
    transport_mode: str = "foot",
    main_tier: str = DEFAULT_MAIN_TIER,
) -> Dict[str, Any]:
    """External entrypoint: full search perimeter pipeline."""
    engine = SearchPerimeterEngine()
    perimeter_info = engine.compute(age_years, avg_speed_m_per_min, minutes_elapsed, epicentre, transport_mode)
    perimeter = perimeter_info["perimeter"]
    intersecting = find_roads_intersecting_perimeter(perimeter, roads or [])
    leading = roads_leading_to_main_road(intersecting, roads or [], main_tier=main_tier)
    segments = divide_geographic_area(intersecting.get("total_road_length_km") or 0.0)
    return {
        "engine": "python_search_perimeter_engine",
        "radius_km": perimeter_info.get("radius_km"),
        "perimeter": perimeter,
        "epicentre": perimeter_info.get("epicentre"),
        "age_years": age_years,
        "avg_speed_m_per_min": avg_speed_m_per_min,
        "minutes_elapsed": minutes_elapsed,
        "transport_mode": transport_mode,
        "intersecting_road_count": intersecting.get("intersecting_road_count", 0),
        "intersecting_roads": intersecting.get("intersecting_roads", []),
        "total_road_length_km": intersecting.get("total_road_length_km", 0.0),
        "leading_roads_to_main": leading,
        "geographic_segments": segments,
        "value_added": True,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Python search perimeter engine")
    parser.add_argument("--age", type=float, default=6.0)
    parser.add_argument("--speed", type=float, default=WALK_SPEED_DEFAULT_M_PER_MIN)
    parser.add_argument("--minutes", type=float, default=30.0)
    parser.add_argument("--lat", type=float, default=36.7538)
    parser.add_argument("--lon", type=float, default=3.0588)
    parser.add_argument("--radius", type=float, default=None)
    parser.add_argument("--roads", type=str, default=None, help="JSON file of road features")
    parser.add_argument("--output", type=str, default=None)
    args = parser.parse_args(argv)

    roads: List[Dict[str, Any]] = []
    if args.roads:
        with open(args.roads, "r", encoding="utf-8") as fh:
            payload = json.load(fh)
        roads = payload.get("roads") or payload.get("features") or payload if isinstance(payload, list) else []

    engine = SearchPerimeterEngine()
    result = engine.compute(args.age, args.speed, args.minutes, {"lat": args.lat, "lon": args.lon}, "foot")
    perimeter_info = engine.perimeter_for(args.age, args.speed, {"lat": args.lat, "lon": args.lon}, args.minutes, "foot")
    perimeter = perimeter_info["perimeter"]
    intersecting = find_roads_intersecting_perimeter(perimeter, roads)
    leading = roads_leading_to_main_road(intersecting, roads)
    segments = divide_geographic_area(intersecting.get("total_road_length_km") or 0.0)

    out: Dict[str, Any] = {
        "engine": "python_search_perimeter_engine",
        "radius_km": perimeter_info["radius_km"],
        "perimeter": perimeter,
        "epicentre": {"lat": args.lat, "lon": args.lon},
        "age_years": args.age,
        "avg_speed_m_per_min": args.speed,
        "minutes_elapsed": args.minutes,
        "transport_mode": "foot",
        "intersecting_road_count": intersecting.get("intersecting_road_count", 0),
        "intersecting_roads": intersecting.get("intersecting_roads", []),
        "total_road_length_km": intersecting.get("total_road_length_km", 0.0),
        "leading_roads_to_main": leading,
        "geographic_segments": segments,
        "value_added": True,
    }
    text = json.dumps(out, ensure_ascii=False, default=lambda o: o.__dict__ if hasattr(o, "__dict__") else str(o))
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, default=lambda o: o.__dict__ if hasattr(o, "__dict__") else str(o))
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
