/**
 * Geofencing, smart urban & road-based polygon sectors, terrain classification,
 * mode/terrain/accuracy corridor coverage with incremental updates, threshold-based clearing,
 * and sector probability weighting.
 */

const turf = require('@turf/turf');
const {
  projectToKm,
  unprojectFromKm,
  computeClippedVoronoiCells,
  trackIntersectsPolygonKm,
  buildFallbackUrbanSeeds
} = require('./urbanPartition');

const EARTH_RADIUS_KM = 6371;

const TERRAIN_TYPES = {
  urban: {
    key: 'urban',
    label: 'منطقة سكنية وعمرانية',
    shortLabel: 'سكنية',
    priority: 'عالية',
    guidance: 'تمشيط الأزقة، المداخل، الكاميرات والمحلات التجارية',
    color: '#a855f7'
  },
  roads: {
    key: 'roads',
    label: 'محاور طرق ومحطات نقل',
    shortLabel: 'طرق ومحطات',
    priority: 'قصوى',
    guidance: 'مراقبة التقاطعات، مواقف الحافلات ومخارج الحي',
    color: '#38bdf8'
  },
  open: {
    key: 'open',
    label: 'حدائق وساحات مفتوحة',
    shortLabel: 'مساحات مفتوحة',
    priority: 'متوسطة',
    guidance: 'مسح بصري سريع وتغطية بالمتطوعين والدراجات',
    color: '#22c55e'
  },
  rough: {
    key: 'rough',
    label: 'أراضٍ وعرة / أحراش أو وديان',
    shortLabel: 'وعرة / أحراش',
    priority: 'تخصصية',
    guidance: 'يتطلب فرق بحث راجلة مجهزة وإضاءة وكشافات',
    color: '#f97316'
  }
};

const BASE_CORRIDOR_KM = {
  foot: 0.04,
  vehicle: 0.09,
  drone: 0.14
};

const TERRAIN_WIDTH_FACTOR = {
  urban: 0.75,
  roads: 1.0,
  open: 1.4,
  rough: 0.65
};

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

function evaluateGeofence(point, fence) {
  const distanceKm = haversineDistanceKm(
    Number(point.lat),
    Number(point.lon),
    Number(fence.lat),
    Number(fence.lon)
  );
  return {
    inside: distanceKm <= Number(fence.radiusKm),
    distanceKm: Math.round(distanceKm * 100) / 100
  };
}

function partitionDevicesByGeofence(devices, fence) {
  const inside = [];
  const outside = [];
  for (const device of devices) {
    const result = evaluateGeofence({ lat: device.lat, lon: device.lon }, fence);
    const enriched = { ...device, distanceKm: result.distanceKm };
    if (result.inside) inside.push(enriched);
    else outside.push(enriched);
  }
  return { inside, outside };
}

function computeCorridorBufferKm({ mode = 'foot', terrain = 'urban', gpsAccuracyM = 10 } = {}) {
  const base = BASE_CORRIDOR_KM[mode] || BASE_CORRIDOR_KM.foot;
  const factor = TERRAIN_WIDTH_FACTOR[terrain] || 1.0;
  const accKm = Math.min(0.05, Math.max(0, Number(gpsAccuracyM) || 0) / 1000 * 0.5);
  return Math.round((base * factor + accKm) * 10000) / 10000;
}

function generateSearchSectors(centerLat, centerLon, radiusKm, options = {}) {
  const lat = Number(centerLat);
  const lon = Number(centerLon);
  const rKm = Math.max(0.5, Number(radiusKm));
  const overrides = options.overrides || {};
  const seeds =
    Array.isArray(options.urbanSeeds) && options.urbanSeeds.length >= 4
      ? options.urbanSeeds
      : buildFallbackUrbanSeeds(rKm);
  const partitionSource = options.partitionSource || (options.urbanSeeds ? 'osm_roads' : 'urban_arterial');

  const cells = computeClippedVoronoiCells(seeds, rKm);

  return cells.map((cell, idx) => {
    const id = `Z-${String(idx + 1).padStart(2, '0')}`;
    const defaultTerrain = TERRAIN_TYPES[cell.seed.terrain] ? cell.seed.terrain : 'urban';
    const terrainKey =
      overrides[id] && TERRAIN_TYPES[overrides[id]] ? overrides[id] : defaultTerrain;
    const terrainInfo = TERRAIN_TYPES[terrainKey];

    const centerGeo = unprojectFromKm(cell.centroidKm.x, cell.centroidKm.y, lat, lon);
    const polygon = cell.polyKm.map((pt) => {
      const geo = unprojectFromKm(pt.x, pt.y, lat, lon);
      return [geo.lat, geo.lon];
    });
    const distFromCenterKm = Math.round(Math.hypot(cell.centroidKm.x, cell.centroidKm.y) * 100) / 100;
    const bearingDeg = ((Math.atan2(cell.centroidKm.x, cell.centroidKm.y) * 180) / Math.PI + 360) % 360;

    return {
      id,
      zoneName: cell.seed.name || `القطاع الحضري ${idx + 1}`,
      landmarks: Array.isArray(cell.seed.landmarks) ? cell.seed.landmarks : [],
      centerLat: centerGeo.lat,
      centerLon: centerGeo.lon,
      polygon,
      _polyKm: cell.polyKm,
      bearingDeg: Math.round(bearingDeg),
      areaKm2: Math.round(cell.areaKm2 * 100) / 100,
      distanceFromCenterKm: distFromCenterKm,
      terrain: terrainInfo.key,
      terrainLabel: terrainInfo.label,
      terrainShort: terrainInfo.shortLabel,
      terrainColor: terrainInfo.color,
      priority: terrainInfo.priority,
      guidance: terrainInfo.guidance,
      partitionSource
    };
  });
}

function buildTrackBufferFeature(track) {
  const pts = track.points || [];
  if (pts.length === 0) return null;
  const bufKm = track.bufferKm || computeCorridorBufferKm({
    mode: track.mode || (track.roadSource === 'osrm_route' ? 'vehicle' : 'foot'),
    terrain: track.terrain || 'urban',
    gpsAccuracyM: track.gpsAccuracyM ?? 10
  });
  if (pts.length >= 2) {
    return turf.buffer(turf.lineString(pts.map((p) => [Number(p.lon), Number(p.lat)])), bufKm, { units: 'kilometers' });
  }
  return turf.buffer(turf.point([Number(pts[0].lon), Number(pts[0].lat)]), bufKm, { units: 'kilometers' });
}

function unionGeoPolygons(existingCorridor, newBuffers) {
  const items = [];
  if (existingCorridor) {
    if (existingCorridor.type === 'FeatureCollection') items.push(...existingCorridor.features);
    else items.push(existingCorridor);
  }
  for (const b of newBuffers) {
    if (b) items.push(b);
  }
  if (items.length === 0) return null;
  if (items.length === 1) return items[0];
  try {
    return turf.union(turf.featureCollection(items));
  } catch {
    return turf.featureCollection(items);
  }
}

function sectorToTurfPolygon(polygon) {
  const ring = polygon.map(([lt, ln]) => [Number(ln), Number(lt)]);
  if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
    ring.push(ring[0]);
  }
  return turf.polygon([ring]);
}

function intersectionAreaKm2(sectorPolyFeat, corridorGeoJSON) {
  if (!corridorGeoJSON) return 0;
  try {
    const geoms = corridorGeoJSON.type === 'FeatureCollection' ? corridorGeoJSON.features : [corridorGeoJSON];
    let areaM2 = 0;
    for (const g of geoms) {
      const inter = turf.intersect(turf.featureCollection([sectorPolyFeat, g]));
      if (inter) areaM2 += turf.area(inter);
    }
    return areaM2 / 1e6;
  } catch {
    return 0;
  }
}

function computeSectorProbability(sec, alert) {
  const rKm = Math.max(0.5, Number(alert.radiusKm) || 5);
  const age = Number(alert.age ?? 7);
  const distNorm = Math.min(1, sec.distanceFromCenterKm / rKm);
  // Proximity decay (closer to epicenter -> higher weight)
  const distScore = 1 - 0.55 * distNorm;

  // Terrain prior adjusted by child age
  const terrainWeights = age <= 5
    ? { urban: 1.0, open: 0.9, roads: 0.78, rough: 0.5 }
    : { roads: 1.0, urban: 0.9, open: 0.8, rough: 0.65 };
  const tWeight = terrainWeights[sec.terrain] || 0.75;

  // Directional weighting if last-seen bearing is supplied
  let dirFactor = 1.0;
  if (Number.isFinite(Number(alert.lastSeenBearingDeg))) {
    const diffRad = toRadians(sec.bearingDeg - Number(alert.lastSeenBearingDeg));
    dirFactor = 0.85 + 0.35 * ((Math.cos(diffRad) + 1) / 2);
  }

  return Math.round(Math.min(1, distScore * tWeight * dirFactor) * 1000) / 1000;
}

/**
 * Evaluates search coverage incrementally with mode/terrain/accuracy corridors,
 * threshold-based clearing (default 85%), separate visited vs cleared state, and probability ranking.
 */
function evaluateSearchCoverage(alert, options = {}) {
  const lat = Number(alert.lat);
  const lon = Number(alert.lon);
  const rKm = Number(alert.radiusKm);
  const clearThreshold = Number(options.clearThreshold ?? alert.sectorClearThreshold ?? 0.85);

  const sectors = generateSearchSectors(lat, lon, rKm, {
    urbanSeeds: alert.urbanSeeds,
    partitionSource: alert.partitionSource,
    overrides: alert.sectorOverrides || {}
  });

  const tracks = Array.isArray(alert.tracks) ? alert.tracks : [];
  const manualCleared = new Set(Array.isArray(alert.clearedSectors) ? alert.clearedSectors : []);
  const manualMeta = alert.clearedSectorMeta || {};

  // Incremental corridor update if caller passed _corridorCache or alert._corridorCache
  const cache = options.corridorCache || alert._corridorCache;
  let corridorGeoJSON = null;
  if (cache && cache.corridorGeoJSON && Number.isInteger(cache.processedCount) && cache.processedCount <= tracks.length) {
    const deltaTracks = tracks.slice(cache.processedCount);
    const newBuffers = deltaTracks.map(buildTrackBufferFeature).filter(Boolean);
    corridorGeoJSON = newBuffers.length > 0
      ? unionGeoPolygons(cache.corridorGeoJSON, newBuffers)
      : cache.corridorGeoJSON;
    cache.corridorGeoJSON = corridorGeoJSON;
    cache.processedCount = tracks.length;
  } else {
    const allBuffers = tracks.map(buildTrackBufferFeature).filter(Boolean);
    corridorGeoJSON = unionGeoPolygons(null, allBuffers);
    if (cache) {
      cache.corridorGeoJSON = corridorGeoJSON;
      cache.processedCount = tracks.length;
    }
  }

  const corridorAreaKm2 = corridorGeoJSON
    ? Math.round((turf.area(corridorGeoJSON) / 1e6) * 1000) / 1000
    : 0;

  const tracksKm = tracks.map((tr) =>
    (tr.points || []).map((p) => projectToKm(Number(p.lat), Number(p.lon), lat, lon))
  );

  let clearedCount = 0;
  let visitedCount = 0;
  let coveredAreaKm2 = 0;
  let totalAreaKm2 = 0;
  const terrainStats = {};

  for (const key of Object.keys(TERRAIN_TYPES)) {
    terrainStats[key] = {
      ...TERRAIN_TYPES[key],
      totalSectors: 0,
      coveredSectors: 0,
      visitedSectors: 0,
      remainingSectors: 0
    };
  }

  const enrichedSectors = sectors.map((sec) => {
    totalAreaKm2 += sec.areaKm2;
    terrainStats[sec.terrain].totalSectors += 1;

    let trackHits = 0;
    for (const ptsKm of tracksKm) {
      if (trackIntersectsPolygonKm(ptsKm, sec._polyKm)) {
        trackHits += 1;
      }
    }

    const secPoly = sectorToTurfPolygon(sec.polygon);
    const interKm2 = intersectionAreaKm2(secPoly, corridorGeoJSON);
    const coverageRatio = sec.areaKm2 > 0 ? Math.min(1, Math.round((interKm2 / sec.areaKm2) * 1000) / 1000) : 0;

    let status = 'remaining';
    if (manualCleared.has(sec.id) || coverageRatio >= clearThreshold) {
      status = 'cleared';
      clearedCount += 1;
      coveredAreaKm2 += sec.areaKm2;
      terrainStats[sec.terrain].coveredSectors += 1;
    } else if (trackHits >= 1 || coverageRatio > 0.005) {
      status = 'visited';
      visitedCount += 1;
      coveredAreaKm2 += interKm2;
      terrainStats[sec.terrain].visitedSectors += 1;
      terrainStats[sec.terrain].remainingSectors += 1;
    } else {
      terrainStats[sec.terrain].remainingSectors += 1;
    }

    const probabilityScore = computeSectorProbability(sec, alert);
    const { _polyKm, ...publicSector } = sec;

    return {
      ...publicSector,
      status,
      cleared: status === 'cleared',
      visited: status === 'visited' || status === 'cleared',
      coverageRatio,
      clearThreshold,
      trackHits,
      probabilityScore,
      clearedBy: manualMeta[sec.id]?.clearedBy || null,
      clearedAt: manualMeta[sec.id]?.clearedAt || null
    };
  });

  // Assign priority rank sorted by probabilityScore descending
  const ranked = enrichedSectors
    .slice()
    .sort((a, b) => b.probabilityScore - a.probabilityScore);
  ranked.forEach((sec, idx) => {
    sec.priorityRank = idx + 1;
  });

  const totalSectors = enrichedSectors.length;
  const remainingSectors = enrichedSectors
    .filter((s) => s.status !== 'cleared')
    .sort((a, b) => b.probabilityScore - a.probabilityScore);

  const totalRounded = Math.round(totalAreaKm2 * 100) / 100;
  const coveredRounded = Math.min(totalRounded, Math.round(coveredAreaKm2 * 100) / 100);
  const remainingRounded = Math.max(0, Math.round((totalRounded - coveredRounded) * 100) / 100);
  const coveragePercent =
    totalSectors > 0 ? Math.min(100, Math.round((coveredRounded / (totalAreaKm2 || 1)) * 1000) / 10) : 0;

  let totalTrackDistanceKm = 0;
  for (const tr of tracks) {
    const pts = tr.points || [];
    for (let i = 0; i < pts.length - 1; i++) {
      totalTrackDistanceKm += haversineDistanceKm(pts[i].lat, pts[i].lon, pts[i + 1].lat, pts[i + 1].lon);
    }
  }

  return {
    sectors: enrichedSectors,
    remainingSectors,
    totalSectors,
    clearedCount,
    coveredCount: clearedCount, // backwards-compatible alias
    visitedCount,
    remainingCount: remainingSectors.length,
    clearThreshold,
    coveragePercent,
    totalAreaKm2: totalRounded,
    coveredAreaKm2: coveredRounded,
    remainingAreaKm2: remainingRounded,
    corridorAreaKm2,
    corridorGeoJSON,
    totalTrackDistanceKm: Math.round(totalTrackDistanceKm * 100) / 100,
    partitionSource: sectors[0]?.partitionSource || 'urban_arterial',
    terrainStats: Object.values(terrainStats).filter((t) => t.totalSectors > 0)
  };
}

module.exports = {
  TERRAIN_TYPES,
  haversineDistanceKm,
  evaluateGeofence,
  partitionDevicesByGeofence,
  computeCorridorBufferKm,
  generateSearchSectors,
  evaluateSearchCoverage
};
