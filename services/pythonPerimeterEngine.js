/**
 * Node.js adapter for the Python search perimeter engine v2
 * (python/search_perimeter_engine.py).
 *
 * - ONE process per request: perimeter + roads + exits + sectors in a single call
 *   (the old adapter ran Python twice, and the second call never received the
 *   epicentre or age, so road analysis ran around the wrong point).
 * - Roads are sent over stdin: no temp files, no cleanup, no races.
 * - Optional radius override (--radius) so the perimeter matches the alert's
 *   operator-selected radiusKm; the age/speed estimate is kept as metadata.
 * - Boundary crossings are mapped to the operational "exits" contract, and
 *   balanced road sectors are turned into drawable bearing-range wedges.
 * - Road stats (public/branch/residential counts + lengths) are derived from
 *   the engine's clipped road analysis.
 * - Validates input (no more `|| 0` turning a valid coordinate into 0,0).
 * - Timeout, output-size cap, structured error reporting.
 * - Returns camelCase fields; legacy export names are kept.
 */

'use strict';

const { spawn } = require('child_process');
const path = require('path');

const PYTHON_ENGINE = path.join(__dirname, '..', 'python', 'search_perimeter_engine.py');
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
const TIMEOUT_MS = Number(process.env.PERIMETER_TIMEOUT_MS) || 20000;
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
const VALID_MODES = ['foot', 'bicycle', 'vehicle'];

const MIN_RADIUS_KM = 0.5;
const MAX_RADIUS_KM = 50;
const MAX_EXITS = 16;
const MIN_EXIT_SPACING_KM = 0.3;
const EXIT_SPACING_RATIO = 0.12;
const EARTH_RADIUS_KM = 6371;

const TIER_META = {
  public: { label: 'طريق عمومي / وطني', priority: 'قصوى', speedKmH: 70 },
  branch: { label: 'طريق فرعي', priority: 'عالية', speedKmH: 45 },
  residential: { label: 'طريق سكني / أزقة', priority: 'متوسطة', speedKmH: 30 }
};

const TERRAIN_META = {
  urban: { label: 'منطقة سكنية وعمرانية', shortLabel: 'سكنية', color: '#a855f7', priority: 'عالية' },
  roads: { label: 'محاور طرق ومحطات نقل', shortLabel: 'طرق ومحطات', color: '#38bdf8', priority: 'قصوى' },
  open: { label: 'مساحات مفتوحة', shortLabel: 'مساحات مفتوحة', color: '#22c55e', priority: 'متوسطة' },
  rough: { label: 'أراضٍ وعرة / أحراش', shortLabel: 'وعرة', color: '#f97316', priority: 'تخصصية' }
};

const COMPASS_AR = [
  'الشمال',
  'الشمال الشرقي',
  'الشرق',
  'الجنوب الشرقي',
  'الجنوب',
  'الجنوب الغربي',
  'الغرب',
  'الشمال الغربي'
];

class PerimeterEngineError extends Error {
  constructor(message, { code = null, stderr = '', cause = null, kind = 'engine' } = {}) {
    super(message);
    this.name = 'PerimeterEngineError';
    this.code = code;
    this.stderr = stderr;
    this.kind = kind; // 'input' | 'spawn' | 'timeout' | 'engine' | 'output'
    if (cause) this.cause = cause;
  }
}

/**
 * Low-level runner. `stdinData` (string | object) is piped to the process.
 * Resolves with the parsed JSON written to stdout.
 */
function runPython(args, stdinData = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [PYTHON_ENGINE, ...args], {
      cwd: path.join(__dirname, '..'),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });

    const out = [];
    let outBytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new PerimeterEngineError(`Perimeter engine timed out after ${TIMEOUT_MS} ms`, { kind: 'timeout', stderr }));
    }, TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(reject, new PerimeterEngineError('Perimeter engine output too large', { kind: 'output' }));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    child.on('error', (err) => {
      finish(reject, new PerimeterEngineError(`Failed to start Python perimeter engine (${PYTHON_BIN}): ${err.message}`, { kind: 'spawn', cause: err, stderr }));
    });

    child.on('close', (code) => {
      if (code !== 0) {
        // The engine prints {"error": "..."} on stderr with exit code 2 for bad input.
        let detail = stderr.trim();
        let kind = 'engine';
        try {
          const parsed = JSON.parse(detail.split('\n').filter(Boolean).pop() || '{}');
          if (parsed.error) { detail = parsed.error; kind = code === 2 ? 'input' : 'engine'; }
        } catch (_) { /* keep raw stderr */ }
        finish(reject, new PerimeterEngineError(`Perimeter engine failed (exit ${code}): ${detail}`, { code, stderr, kind }));
        return;
      }
      try {
        finish(resolve, JSON.parse(Buffer.concat(out).toString('utf8')));
      } catch (err) {
        finish(reject, new PerimeterEngineError(`Perimeter engine returned invalid JSON: ${err.message}`, { kind: 'output', cause: err, stderr }));
      }
    });

    // Never let an early-exiting child crash Node with EPIPE.
    child.stdin.on('error', () => {});
    if (stdinData !== null && stdinData !== undefined) {
      child.stdin.write(typeof stdinData === 'string' ? stdinData : JSON.stringify(stdinData));
    }
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Input handling
// ---------------------------------------------------------------------------
const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

function buildArgs({ ageYears, avgSpeedMpm, minutesElapsed, epicentre, transportMode,
                     forecastMinutes, sectors, margin, baseKm, radiusKm, hasRoads }) {
  const age = num(ageYears);
  const lat = num(epicentre?.lat);
  const lon = num(epicentre?.lon);
  if (!Number.isFinite(age) || age < 0) throw new PerimeterEngineError('ageYears must be a number >= 0', { kind: 'input' });
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new PerimeterEngineError('epicentre.lat / epicentre.lon are required and must be valid coordinates', { kind: 'input' });
  }
  const minutes = Number.isFinite(num(minutesElapsed)) ? num(minutesElapsed) : 30;
  if (minutes < 0) throw new PerimeterEngineError('minutesElapsed must be >= 0', { kind: 'input' });

  const args = ['--age', String(age), '--minutes', String(minutes), '--lat', String(lat), '--lon', String(lon)];

  const speed = num(avgSpeedMpm);
  if (Number.isFinite(speed) && speed > 0) args.push('--speed', String(speed)); // else: engine picks it from age + mode
  if (transportMode) {
    if (!VALID_MODES.includes(transportMode)) {
      throw new PerimeterEngineError(`transportMode must be one of ${VALID_MODES.join(', ')}`, { kind: 'input' });
    }
    args.push('--mode', transportMode);
  }

  const radius = num(radiusKm);
  if (Number.isFinite(radius) && radius > 0) {
    if (radius < MIN_RADIUS_KM || radius > MAX_RADIUS_KM) {
      throw new PerimeterEngineError(`radiusKm must be between ${MIN_RADIUS_KM} and ${MAX_RADIUS_KM}`, { kind: 'input' });
    }
    args.push('--radius', String(radius));
  }

  const fc = (Array.isArray(forecastMinutes) ? forecastMinutes : []).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  if (fc.length) args.push('--forecast', fc.join(','));
  if (Number.isInteger(sectors) && sectors > 0) args.push('--sectors', String(sectors));
  if (Number.isFinite(num(margin))) args.push('--margin', String(num(margin)));
  if (Number.isFinite(num(baseKm))) args.push('--base-km', String(num(baseKm)));
  if (hasRoads) args.push('--roads', '-');
  return args;
}

/** Accepts [roads], {roads:[...]} or a GeoJSON FeatureCollection; returns what the engine can parse. */
function normalizeRoadsPayload(roads) {
  if (!roads) return null;
  if (Array.isArray(roads)) return roads.length ? { roads } : null;
  if (Array.isArray(roads.roads) || Array.isArray(roads.features)) return roads;
  return null;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------
const round = (value, digits = 3) => {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
};

const toRadians = (deg) => (Number(deg) * Math.PI) / 180;

function normalizeBearing(value) {
  const b = Number(value);
  if (!Number.isFinite(b)) return 0;
  return ((b % 360) + 360) % 360;
}

function compassLabelAr(bearingDeg) {
  const b = normalizeBearing(bearingDeg);
  return COMPASS_AR[Math.round(b / 45) % 8];
}

/** Great-circle destination from a point, bearing (0 = north) and distance. */
function destinationPoint(lat, lon, bearingDeg, distanceKm) {
  const delta = Number(distanceKm) / EARTH_RADIUS_KM;
  const theta = toRadians(bearingDeg);
  const phi1 = toRadians(lat);
  const lambda1 = toRadians(lon);

  const sinPhi2 = Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta);
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
  const lambda2 = lambda1 + Math.atan2(
    Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
    Math.cos(delta) - Math.sin(phi1) * sinPhi2
  );

  return {
    lat: (phi2 * 180) / Math.PI,
    lon: (((lambda2 * 180) / Math.PI + 540) % 360) - 180
  };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------------------------------------------------------------------------
// Output mapping (snake_case engine JSON -> camelCase for the platform)
// ---------------------------------------------------------------------------
function mapRoad(r) {
  return {
    id: r.id,
    name: r.name,
    tier: r.tier,
    roadClass: r.road_class,
    lengthKm: r.length_km,
    crossesBoundary: r.crosses_boundary,
    distanceToMainKm: r.distance_to_main_km,
    leadsToMain: r.leads_to_main,
  };
}

/**
 * The engine balances sectors by road length and reports bearing ranges.
 * Build closed wedge polygons around the epicentre so MapLibre can draw them,
 * plus a stable seed point (x/y in km) usable by the Voronoi sector engine.
 */
function buildSectorRows(rows, out, intersectingRoads) {
  const epicentre = out.epicentre || {};
  const radiusKm = Number(out.radius_km);
  const lat0 = Number(epicentre.lat);
  const lon0 = Number(epicentre.lon);
  if (!Array.isArray(rows) || rows.length === 0 || !Number.isFinite(radiusKm) || !Number.isFinite(lat0) || !Number.isFinite(lon0)) {
    return [];
  }

  const roadById = new Map(intersectingRoads.map((r) => [String(r.id), r]));
  const starts = rows.map((s) => normalizeBearing(s.bearing_from));

  return rows.map((s, index) => {
    const from = starts[index];
    let to = index + 1 < rows.length ? starts[index + 1] : starts[0] + 360;
    if (!(to > from)) to = from + 1;
    const sweep = Math.min(360, to - from);
    const steps = Math.max(2, Math.ceil(sweep / 6));

    const polygon = [[round(lat0, 6), round(lon0, 6)]];
    for (let k = 0; k <= steps; k += 1) {
      const p = destinationPoint(lat0, lon0, from + (sweep * k) / steps, radiusKm);
      polygon.push([round(p.lat, 6), round(p.lon, 6)]);
    }
    polygon.push([round(lat0, 6), round(lon0, 6)]);

    const mid = from + sweep / 2;
    const seed = destinationPoint(lat0, lon0, mid, radiusKm * 0.55);
    const tierKm = s.length_by_tier_km || {};
    const terrain = Number(tierKm.public) >= Number(s.road_length_km) * 0.45 ? 'roads' : 'urban';
    const terrainMeta = TERRAIN_META[terrain];
    const roadNames = (s.road_ids || []).map((id) => roadById.get(String(id))?.name).filter(Boolean);

    return {
      id: `PS-${String(index + 1).padStart(2, '0')}`,
      sector: s.sector,
      engineSector: true,
      zoneName: roadNames[0]
        ? `قطاع ${index + 1} — ${roadNames[0]}`
        : `قطاع ${index + 1} — ${compassLabelAr(mid)}`,
      centerLat: round(seed.lat, 5),
      centerLon: round(seed.lon, 5),
      seedX: round(radiusKm * 0.55 * Math.sin(toRadians(mid)), 4),
      seedY: round(radiusKm * 0.55 * Math.cos(toRadians(mid)), 4),
      polygon,
      bearingDeg: Math.round(mid),
      bearingFrom: s.bearing_from,
      bearingTo: s.bearing_to,
      arcFrom: round(from, 1),
      arcTo: round(to % 360, 1),
      areaKm2: round((Math.PI * radiusKm * radiusKm * sweep) / 360, 2),
      distanceFromCenterKm: round(radiusKm * 0.55, 2),
      terrain,
      terrainLabel: terrainMeta.label,
      terrainShort: terrainMeta.shortLabel,
      terrainColor: terrainMeta.color,
      priority: terrainMeta.priority,
      roadLengthKm: s.road_length_km,
      roadCount: s.road_count,
      roadIds: s.road_ids,
      lengthByTierKm: s.length_by_tier_km,
      partitionSource: 'python_engine'
    };
  });
}

/**
 * Converts engine boundary crossings into the operational exits contract used
 * by the map, the ops panel and the exits database table. Public roads are
 * kept first; nearby duplicate crossings are removed.
 */
function buildExits(out, intersectingRoads) {
  const epicentre = out.epicentre || {};
  const radiusKm = Number(out.radius_km);
  const lat0 = Number(epicentre.lat);
  const lon0 = Number(epicentre.lon);
  if (!Number.isFinite(radiusKm) || !Number.isFinite(lat0) || !Number.isFinite(lon0)) return [];

  const roadById = new Map(intersectingRoads.map((r) => [String(r.id), r]));
  const tierRank = { public: 0, branch: 1, residential: 2 };
  const candidates = (out.boundary_crossings || [])
    .map((e) => ({
      roadId: String(e.road_id || ''),
      tier: TIER_META[e.tier] ? e.tier : 'branch',
      lat: Number(e.lat),
      lon: Number(e.lon),
      bearing: normalizeBearing(e.bearing),
      sector: e.sector
    }))
    .filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lon))
    .sort((a, b) => (tierRank[a.tier] - tierRank[b.tier]) || (a.bearing - b.bearing));

  const minSpacing = Math.max(MIN_EXIT_SPACING_KM, radiusKm * EXIT_SPACING_RATIO);
  const chosen = [];
  for (const candidate of candidates) {
    if (chosen.length >= MAX_EXITS) break;
    if (chosen.some((c) => haversineKm(c.lat, c.lon, candidate.lat, candidate.lon) < minSpacing)) continue;
    chosen.push(candidate);
  }

  return chosen.map((e, index) => {
    const meta = TIER_META[e.tier];
    const road = roadById.get(e.roadId);
    const distanceKm = round(haversineKm(lat0, lon0, e.lat, e.lon), 2) || round(radiusKm, 2);
    const outPoint = destinationPoint(lat0, lon0, e.bearing, radiusKm * 1.18);
    const reachMin = round((distanceKm / meta.speedKmH) * 60, 1);

    return {
      id: `EXT-${String(index + 1).padStart(2, '0')}`,
      roadName: road?.name || `مخرج ${compassLabelAr(e.bearing)}`,
      roadClass: meta.label,
      priority: meta.priority,
      direction: compassLabelAr(e.bearing),
      lat: round(e.lat, 5),
      lon: round(e.lon, 5),
      outLat: round(outPoint.lat, 5),
      outLon: round(outPoint.lon, 5),
      distanceKm,
      assumedSpeedKmH: meta.speedKmH,
      estimatedReachMin: reachMin,
      reachableAt5Min: reachMin <= 5,
      reachableAt10Min: reachMin <= 10,
      reachableAt20Min: reachMin <= 20,
      checkpointPriority: reachMin <= 5 ? 'CRITICAL' : reachMin <= 10 ? 'HIGH' : 'MEDIUM',
      bearing: round(e.bearing, 1),
      sector: e.sector,
      tier: e.tier,
      roadId: e.roadId,
      source: 'python_engine'
    };
  });
}

function buildRoadStats(roads, totalRoadLengthKm, rawCrossingCount, exitCount, sectorCount, leadingCount) {
  const tiers = {
    public: { count: 0, km: 0 },
    branch: { count: 0, km: 0 },
    residential: { count: 0, km: 0 }
  };
  for (const road of roads) {
    const tier = tiers[road.tier] ? road.tier : 'branch';
    tiers[tier].count += 1;
    tiers[tier].km += Number(road.lengthKm) || 0;
  }

  return {
    source: 'python_engine',
    totalSegments: roads.length,
    totalLengthKm: round(totalRoadLengthKm, 2),
    publicCount: tiers.public.count,
    publicKm: round(tiers.public.km, 2),
    branchCount: tiers.branch.count,
    branchKm: round(tiers.branch.km, 2),
    residentialCount: tiers.residential.count,
    residentialKm: round(tiers.residential.km, 2),
    boundaryCrossingCount: rawCrossingCount,
    exitCount,
    searchSectorCount: sectorCount,
    leadingRoadCount: leadingCount
  };
}

function mapResult(out) {
  const intersectingRoads = (out.intersecting_roads || []).map(mapRoad);
  const leadingRoadsToMain = (out.leading_roads_to_main || []).map(mapRoad);
  const searchSectors = buildSectorRows(out.search_sectors, out, intersectingRoads);
  const exits = buildExits(out, intersectingRoads);
  const totalRoadLengthKm = Number(out.total_road_length_km) || 0;
  const rawCrossingCount = Array.isArray(out.boundary_crossings) ? out.boundary_crossings.length : 0;
  const radiusKm = Number(out.radius_km) || 0;
  const estimatedRadiusKm = Number(out.estimated_radius_km ?? out.radius_km) || radiusKm;

  const engineSummary = {
    schemaVersion: out.schema_version,
    radiusKm,
    estimatedRadiusKm,
    radiusSource: out.radius_source || 'estimated',
    radiusCapped: Boolean(out.radius_capped),
    ageYears: out.inputs?.age_years ?? null,
    minutesElapsed: out.inputs?.minutes_elapsed ?? null,
    transportMode: out.inputs?.transport_mode || null,
    intersectingRoadCount: out.intersecting_road_count ?? intersectingRoads.length,
    totalRoadLengthKm: round(totalRoadLengthKm, 2),
    boundaryCrossingCount: rawCrossingCount,
    exitCount: exits.length,
    sectorCount: searchSectors.length,
    leadingRoadCount: leadingRoadsToMain.length,
    // MVT-sourced roads often carry no name; only show labelled roads so the
    // UI never prints synthetic ids such as "road-1032".
    topRoads: intersectingRoads
      .filter((r) => typeof r.name === 'string' && r.name.trim())
      .sort((a, b) => {
        const rank = { public: 0, branch: 1, residential: 2 };
        return (rank[a.tier] ?? 3) - (rank[b.tier] ?? 3) || (Number(b.lengthKm) || 0) - (Number(a.lengthKm) || 0);
      })
      .slice(0, 5)
      .map((r) => ({
        id: r.id,
        name: r.name,
        tier: r.tier,
        lengthKm: r.lengthKm,
        distanceToMainKm: r.distanceToMainKm
      }))
  };

  const roadStats = {
    ...buildRoadStats(
      intersectingRoads,
      totalRoadLengthKm,
      rawCrossingCount,
      exits.length,
      searchSectors.length,
      leadingRoadsToMain.length
    ),
    engine: engineSummary
  };

  return {
    schemaVersion: out.schema_version,
    radiusKm,
    estimatedRadiusKm,
    radiusSource: out.radius_source || 'estimated',
    likelyRadiusKm: out.likely_radius_km,
    radiusCapped: Boolean(out.radius_capped),
    epicentre: out.epicentre,
    perimeter: out.perimeter,                    // [lat, lon] ring (legacy)
    perimeterGeoJson: out.perimeter_geojson,     // GeoJSON Polygon, ready for MapLibre
    ageYears: out.inputs?.age_years,
    avgSpeedMpm: out.inputs?.speed_m_per_min,
    minutesElapsed: out.inputs?.minutes_elapsed,
    transportMode: out.inputs?.transport_mode,
    intersectingRoadCount: out.intersecting_road_count ?? intersectingRoads.length,
    intersectingRoads,
    totalRoadLengthKm,
    leadingRoadsToMain,
    mainRoadJunctions: (out.main_road_junctions || []).map((j) => ({
      lat: j.lat, lon: j.lon, mainRoads: j.main_roads, connectingRoads: j.connecting_roads,
    })),
    boundaryCrossings: (out.boundary_crossings || []).map((e) => ({
      roadId: e.road_id, tier: e.tier, lat: e.lat, lon: e.lon, bearing: e.bearing, sector: e.sector,
    })),
    exits,
    searchSectors,
    roadStats,
    engineSummary,
    geographicSegments: out.geographic_segments ?? null,
    timeline: (out.timeline || []).map((t) => ({
      minutesElapsed: t.minutes_elapsed, radiusKm: t.radius_km, perimeterGeoJson: t.perimeter_geojson,
      intersectingRoadCount: t.intersecting_road_count, totalRoadLengthKm: t.total_road_length_km,
      boundaryCrossingCount: t.boundary_crossing_count,
    })),
    warnings: out.warnings || [],
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Full pipeline in a single engine call. */
async function runPerimeterPipeline(opts = {}) {
  const payload = normalizeRoadsPayload(opts.roads);
  const args = buildArgs({ ...opts, hasRoads: Boolean(payload) });
  const out = await runPython(args, payload);
  return mapResult(out);
}

/** Perimeter only (no roads). */
async function computePerimeter(opts = {}) {
  return runPerimeterPipeline({ ...opts, roads: null });
}

/**
 * Road tracking. The engine needs the epicentre and radius inputs, so these
 * must now be passed together with the roads (the old signature could not work).
 */
async function trackRoadsAgainstPerimeter(opts = {}) {
  const r = await runPerimeterPipeline(opts);
  return {
    intersectingRoadCount: r.intersectingRoadCount,
    intersectingRoads: r.intersectingRoads,
    totalRoadLengthKm: r.totalRoadLengthKm,
    leadingRoadsToMain: r.leadingRoadsToMain,
    boundaryCrossings: r.boundaryCrossings,
    exits: r.exits,
    searchSectors: r.searchSectors,
    roadStats: r.roadStats,
    geographicSegments: r.geographicSegments,
  };
}

/** Legacy metric (total road length / segment length), kept for existing callers. */
async function divideArea(totalRoadLengthKm, segmentLengthKm = 0.5) {
  const total = Number(totalRoadLengthKm);
  if (!Number.isFinite(total) || total <= 0) return 1;
  const segment = Number(segmentLengthKm) > 0 ? Number(segmentLengthKm) : 0.5;
  return Math.max(1, Math.floor(total / segment));
}

module.exports = {
  PerimeterEngineError,
  runPython,
  computePerimeter,
  trackRoadsAgainstPerimeter,
  divideArea,
  runPerimeterPipeline,
};
