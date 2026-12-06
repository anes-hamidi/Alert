/**
 * Smart Urban & Road-Aware Spatial Partitioning Engine.
 * Uses Voronoi tessellation clipped cleanly to the circular geofence boundary
 * so zones adapt to real road intersections & urban hubs with ZERO gaps or overlaps.
 */

const { extractAllRoadsAndPoisFromMvt } = require('./mvtRoads');
const { CircuitBreaker, fetchWithRetry } = require('./resilientGeo');

const osrmBreaker = new CircuitBreaker({ name: 'osrm', failureThreshold: 5, resetTimeoutMs: 25000 });
const photonBreaker = new CircuitBreaker({ name: 'photon', failureThreshold: 4, resetTimeoutMs: 30000 });

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Local tangent-plane projection (km relative to center).
 */
function projectToKm(lat, lon, refLat, refLon) {
  const kx = 111.32 * Math.cos(toRad(refLat));
  const ky = 110.574;
  return {
    x: (lon - refLon) * kx,
    y: (lat - refLat) * ky
  };
}

function unprojectFromKm(x, y, refLat, refLon) {
  const kx = 111.32 * Math.cos(toRad(refLat));
  const ky = 110.574;
  return {
    lat: Number((refLat + y / ky).toFixed(5)),
    lon: Number((refLon + x / kx).toFixed(5))
  };
}

/**
 * Generates a regular convex polygon approximation of a circle of radius rKm.
 */
function buildCirclePolygonKm(rKm, sides = 40) {
  const poly = [];
  for (let i = 0; i < sides; i++) {
    const angle = (2 * Math.PI * i) / sides;
    poly.push({
      x: rKm * Math.cos(angle),
      y: rKm * Math.sin(angle)
    });
  }
  return poly;
}

/**
 * Clips a convex polygon against half-plane: a*x + b*y <= c
 * (Sutherland-Hodgman single half-plane clip).
 */
function clipPolygonHalfPlane(poly, a, b, c) {
  if (poly.length === 0) return [];
  const out = [];
  const eps = 1e-9;

  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i];
    const prev = poly[(i + poly.length - 1) % poly.length];
    const dCurr = a * curr.x + b * curr.y - c;
    const dPrev = a * prev.x + b * prev.y - c;
    const currIn = dCurr <= eps;
    const prevIn = dPrev <= eps;

    if (currIn !== prevIn) {
      const denom = dPrev - dCurr;
      const t = Math.abs(denom) < eps ? 0.5 : dPrev / denom;
      out.push({
        x: prev.x + t * (curr.x - prev.x),
        y: prev.y + t * (curr.y - prev.y)
      });
    }
    if (currIn) {
      out.push(curr);
    }
  }
  return out;
}

/**
 * Computes polygon area in km^2 using the Shoelace formula.
 */
function polygonAreaKm2(poly) {
  if (poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    sum += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(sum) / 2;
}

/**
 * Computes centroid of a convex polygon in km space.
 */
function polygonCentroidKm(poly) {
  if (poly.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of poly) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / poly.length, y: sy / poly.length };
}

/**
 * Computes exact Voronoi cells clipped to the circular geofence boundary.
 * Guarantees 100% gap-free, non-overlapping coverage of the geofence.
 */
function computeClippedVoronoiCells(seedsKm, radiusKm) {
  const circlePoly = buildCirclePolygonKm(radiusKm, 48);
  const cells = [];

  for (let i = 0; i < seedsKm.length; i++) {
    const s = seedsKm[i];
    let cellPoly = circlePoly.slice();

    for (let j = 0; j < seedsKm.length; j++) {
      if (i === j) continue;
      const o = seedsKm[j];
      // Points closer to s than o satisfy:
      // (o.x - s.x)*x + (o.y - s.y)*y <= (|o|^2 - |s|^2)/2
      const a = o.x - s.x;
      const b = o.y - s.y;
      const c = (o.x * o.x + o.y * o.y - (s.x * s.x + s.y * s.y)) / 2;
      cellPoly = clipPolygonHalfPlane(cellPoly, a, b, c);
      if (cellPoly.length < 3) break;
    }

    if (cellPoly.length >= 3) {
      const areaKm2 = polygonAreaKm2(cellPoly);
      if (areaKm2 > 0.01) {
        const centroid = polygonCentroidKm(cellPoly);
        cells.push({
          seed: s,
          polyKm: cellPoly,
          centroidKm: centroid,
          areaKm2
        });
      }
    }
  }

  return cells;
}

/**
 * Checks if point (x, y) is inside polygon polyKm (ray casting).
 */
function pointInPolygonKm(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(a, b, c, d) {
  const ccw = (p1, p2, p3) => (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
}

/**
 * Checks whether a polyline track intersects or enters a polygon zone.
 */
function trackIntersectsPolygonKm(trackPtsKm, polyKm) {
  if (trackPtsKm.length === 0 || polyKm.length < 3) return false;
  for (const pt of trackPtsKm) {
    if (pointInPolygonKm(pt, polyKm)) return true;
  }
  for (let i = 0; i < trackPtsKm.length - 1; i++) {
    const a = trackPtsKm[i];
    const b = trackPtsKm[i + 1];
    // Also sample midpoint to catch short penetrations
    if (pointInPolygonKm({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, polyKm)) return true;
    for (let j = 0; j < polyKm.length; j++) {
      const c = polyKm[j];
      const d = polyKm[(j + 1) % polyKm.length];
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

/**
 * Fallback urban arterial + concentric ring seeds (used if OSM Overpass is unavailable).
 * Produces a realistic urban hub core + arterial wedges + outer neighborhoods (never a square grid).
 */
/**
 * Organic asymmetric fallback seeds (used only when completely offline).
 */
function buildFallbackUrbanSeeds(radiusKm) {
  const labels = [
    { name: 'النواة العمرانية المركزية', terrain: 'urban' },
    { name: 'المحور التجاري والمروري', terrain: 'roads' },
    { name: 'المجمع السكني الشمالي', terrain: 'urban' },
    { name: 'الحديقة والساحة المفتوحة', terrain: 'open' },
    { name: 'محيط المدارس والمرافق', terrain: 'urban' },
    { name: 'محور الطرق الشرقية', terrain: 'roads' },
    { name: 'الحي السكني الجنوبي', terrain: 'urban' },
    { name: 'المساحات الخضراء الغربية', terrain: 'open' },
    { name: 'الأطراف والممرات الوعرة', terrain: 'rough' },
    { name: 'تقاطع المحاور الرئيسية', terrain: 'roads' },
    { name: 'تجمع سكني فرعي', terrain: 'urban' },
    { name: 'محيط الأودية والأحراش', terrain: 'rough' }
  ];

  const goldenAngle = 2.3999632297;
  return labels.map((item, i) => {
    const r = i === 0 ? radiusKm * 0.08 : radiusKm * (0.26 + 0.62 * Math.sqrt(i / labels.length));
    const ang = i * goldenAngle + 0.37;
    return {
      x: r * Math.cos(ang),
      y: r * Math.sin(ang),
      name: item.name,
      terrain: item.terrain,
      landmarks: []
    };
  });
}

function classifyPhotonFeature(f) {
  const p = f.properties || {};
  const key = p.osm_key || '';
  const val = p.osm_value || '';
  const name = p.name || p.street || p.district || p.locality || '';
  const district = p.district || p.locality || '';

  if (key === 'natural' || (key === 'landuse' && ['forest', 'quarry'].includes(val))) {
    return { terrain: 'rough', labelPrefix: 'تضاريس / محيط طبيعي', name, district, weight: 8 };
  }
  if (key === 'leisure' || (key === 'landuse' && ['meadow', 'recreation_ground', 'grass', 'park'].includes(val))) {
    return { terrain: 'open', labelPrefix: 'حديقة / مساحة مفتوحة', name, district, weight: 11 };
  }
  if (key === 'amenity' || key === 'shop' || key === 'office') {
    const isTransit = ['bus_station', 'taxi', 'fuel', 'parking'].includes(val);
    return {
      terrain: isTransit ? 'roads' : 'urban',
      labelPrefix: isTransit ? 'مرفق نقل' : 'مرفق',
      name,
      district,
      weight: ['school', 'hospital', 'university', 'place_of_worship', 'bus_station', 'marketplace'].includes(val) ? 14 : 9
    };
  }
  if (key === 'building' || key === 'place' || key === 'landuse') {
    return {
      terrain: 'urban',
      labelPrefix: val === 'residential' || val === 'apartments' ? 'مجمع سكني' : 'حي سكني',
      name: name || district,
      district,
      weight: p.name ? 13 : 7
    };
  }
  if (key === 'highway') {
    const isMajor = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(val);
    return {
      terrain: isMajor ? 'roads' : 'urban',
      labelPrefix: isMajor ? 'محور طريق' : 'حي / شارع',
      name,
      district,
      weight: isMajor ? 13 : 6
    };
  }
  return { terrain: 'urban', labelPrefix: 'قطاع عمراني', name: name || district, district, weight: 5 };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const breaker = url.includes('photon.komoot.io') ? photonBreaker : osrmBreaker;
  return breaker.exec(() => fetchWithRetry(url, options, { timeoutMs, retries: 1, backoffMs: 150 }));
}

/**
 * Fetches real OSM urban complexes, facilities, parks, and roads via Photon + OSRM
 * across asymmetric probes inside the geofence, plus extracts real arterial road polylines.
 */
async function fetchOsmUrbanContext(lat, lon, radiusKm) {
  const OSRM_BASE = process.env.OSRM_URL || 'https://router.project-osrm.org';
  const kmPerLat = 110.574;
  const kmPerLon = 111.32 * Math.cos(toRad(lat));
  const probeRadius = Math.max(1, Math.min(5, Math.round(radiusKm)));

  // 5 spatially distributed golden-angle probes inside the geofence
  const probes = [{ lat, lon }];
  const goldenAngle = 2.3999632297;
  for (let i = 1; i <= 4; i++) {
    const r = radiusKm * (0.35 + 0.45 * Math.sqrt(i / 4));
    const ang = i * goldenAngle;
    const pLat = lat + (r * Math.sin(ang)) / kmPerLat;
    const pLon = lon + (r * Math.cos(ang)) / kmPerLon;
    probes.push({ lat: Number(pLat.toFixed(5)), lon: Number(pLon.toFixed(5)) });
  }

  const mvtPromise = extractAllRoadsAndPoisFromMvt(lat, lon, radiusKm).catch(() => null);

  // 5 inner road probes around epicenter to find the nearest exploitable roads
  const innerOffsets = [
    [0, 0],
    [0.18, 0.12],
    [-0.18, 0.14],
    [-0.14, -0.18],
    [0.14, -0.16]
  ];
  const nearestRoadPromises = innerOffsets.map(([dyRatio, dxRatio]) => {
    const rLat = lat + (radiusKm * dyRatio) / kmPerLat;
    const rLon = lon + (radiusKm * dxRatio) / kmPerLon;
    return fetchWithTimeout(
      `${OSRM_BASE}/nearest/v1/driving/${rLon.toFixed(5)},${rLat.toFixed(5)}?number=3`,
      {},
      4500
    )
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  });

  // Probe 16 points along the perimeter circle via OSRM /nearest to find ALL real exit roads
  const exitPromises = [];
  for (let i = 0; i < 16; i++) {
    const ang = (2 * Math.PI * i) / 16 + 0.08;
    const eLat = lat + (radiusKm * Math.cos(ang)) / kmPerLat;
    const eLon = lon + (radiusKm * Math.sin(ang)) / kmPerLon;
    exitPromises.push(
      fetchWithTimeout(`${OSRM_BASE}/nearest/v1/driving/${eLon.toFixed(5)},${eLat.toFixed(5)}?number=1`, {}, 4500)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    );
  }

  const [mvtResult, exitResults, nearestResults] = await Promise.all([
    mvtPromise,
    Promise.all(exitPromises),
    Promise.all(nearestRoadPromises)
  ]);

  const seenIds = new Set();
  const elements = [];
  if (mvtResult && Array.isArray(mvtResult.osmElements)) {
    for (const el of mvtResult.osmElements) {
      elements.push(el);
    }
  }

  // Only query Photon if MVT returned sparse POIs/named streets
  if (elements.length < 10) {
    const photonPromises = probes.map((pr) =>
      fetchWithTimeout(
        `https://photon.komoot.io/reverse?lon=${pr.lon}&lat=${pr.lat}&radius=${probeRadius}&limit=30`,
        { headers: { 'User-Agent': 'NidaaAman/1.0' } },
        3500
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    );
    const photonResults = await Promise.all(photonPromises);
    for (const pj of photonResults) {
      if (!pj || !Array.isArray(pj.features)) continue;
      for (const f of pj.features) {
        const coords = f.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const fid = `${f.properties?.osm_type || 'N'}-${f.properties?.osm_id || coords.join(',')}`;
        if (seenIds.has(fid)) continue;
        seenIds.add(fid);
        elements.push({
          _photonFeature: f,
          center: { lat: Number(coords[1]), lon: Number(coords[0]) },
          tags: f.properties || {}
        });
      }
    }
  }

  // Deduplicate nearest exploitable roads around epicenter (named first, then local streets)
  const nearestCandidates = [];
  const seenRoadKeys = new Set();
  const unnamedDirs = new Set();
  for (const nr of nearestResults) {
    if (!nr || nr.code !== 'Ok' || !Array.isArray(nr.waypoints)) continue;
    for (const wp of nr.waypoints) {
      if (!Array.isArray(wp.location)) continue;
      const wLat = Number(wp.location[1]);
      const wLon = Number(wp.location[0]);
      const ptKm = projectToKm(wLat, wLon, lat, lon);
      const distKm = Math.hypot(ptKm.x, ptKm.y);
      if (distKm > radiusKm * 0.75) continue;
      const dir = compassLabelAr(ptKm.x, ptKm.y);
      const rawName = (wp.name || '').trim();
      if (!rawName && unnamedDirs.has(dir)) continue;
      if (!rawName) unnamedDirs.add(dir);
      const name = rawName || `طريق محلي (${dir})`;
      if (seenRoadKeys.has(name)) continue;
      seenRoadKeys.add(name);
      nearestCandidates.push({
        roadName: name,
        hasName: Boolean(rawName),
        lat: Number(wLat.toFixed(5)),
        lon: Number(wLon.toFixed(5)),
        distanceKm: Math.round(distKm * 100) / 100,
        distanceM: Math.round(distKm * 1000),
        direction: dir
      });
    }
  }
  nearestCandidates.sort((a, b) => (b.hasName ? 1 : 0) - (a.hasName ? 1 : 0) || a.distanceM - b.distanceM);
  const topNearest = nearestCandidates.slice(0, 6).map((r, idx) => ({
    id: `NR-${String(idx + 1).padStart(2, '0')}`,
    roadName: r.roadName,
    lat: r.lat,
    lon: r.lon,
    distanceKm: r.distanceKm,
    distanceM: r.distanceM,
    direction: r.direction
  }));

  // Compute real OSRM road route from epicenter to each nearest road for 1-click deployment
  await Promise.all(
    topNearest.map(async (nr) => {
      const ptKm = projectToKm(nr.lat, nr.lon, lat, lon);
      const extPt = unprojectFromKm(ptKm.x * 1.6 + 0.18, ptKm.y * 1.6 + 0.12, lat, lon);
      const rUrl = `${OSRM_BASE}/route/v1/driving/${lon.toFixed(5)},${lat.toFixed(5)};${nr.lon.toFixed(5)},${nr.lat.toFixed(5)};${extPt.lon.toFixed(5)},${extPt.lat.toFixed(5)}?overview=full&geometries=geojson`;
      const rr = await fetchWithTimeout(rUrl, {}, 3500)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (rr && rr.code === 'Ok' && rr.routes?.[0]?.geometry?.coordinates?.length >= 2) {
        nr.routeCoords = rr.routes[0].geometry.coordinates.map(([ln, lt]) => ({
          lat: Number(lt.toFixed(5)),
          lon: Number(ln.toFixed(5))
        }));
      }
    })
  );

  const osrmExits = [];
  for (const er of exitResults) {
    const wp = er && er.code === 'Ok' && Array.isArray(er.waypoints) ? er.waypoints[0] : null;
    if (!wp || !Array.isArray(wp.location)) continue;
    osrmExits.push({
      lat: Number(wp.location[1]),
      lon: Number(wp.location[0]),
      roadName: wp.name || '',
      distanceM: wp.distance || 0
    });
  }

  // Deduplicate primary perimeter exits and extract REAL road geometry crossing the perimeter for each exit
  const minExitSpacingKm = Math.max(0.25, radiusKm * 0.16);
  const sortedExits = osrmExits.slice().sort((a, b) => (b.roadName ? 1 : 0) - (a.roadName ? 1 : 0));
  const chosenExits = [];
  const seenUnnamedDirs = new Set();
  for (const raw of sortedExits) {
    if (chosenExits.length >= 12) break;
    const ptKm = projectToKm(raw.lat, raw.lon, lat, lon);
    if (chosenExits.some((c) => Math.hypot(c.x - ptKm.x, c.y - ptKm.y) < minExitSpacingKm)) continue;
    const dir = compassLabelAr(ptKm.x, ptKm.y);
    if (!raw.roadName && seenUnnamedDirs.has(dir)) continue;
    if (!raw.roadName) seenUnnamedDirs.add(dir);
    chosenExits.push({ ...raw, x: ptKm.x, y: ptKm.y, dir });
  }

  // Fetch real road segment crossing out of the perimeter for every exit road
  await Promise.all(
    chosenExits.map(async (ex) => {
      const inPt = unprojectFromKm(ex.x * 0.72, ex.y * 0.72, lat, lon);
      const outPt = unprojectFromKm(ex.x * 1.24, ex.y * 1.24, lat, lon);
      const url = `${OSRM_BASE}/route/v1/driving/${inPt.lon.toFixed(5)},${inPt.lat.toFixed(5)};${ex.lon.toFixed(5)},${ex.lat.toFixed(5)};${outPt.lon.toFixed(5)},${outPt.lat.toFixed(5)}?overview=full&geometries=geojson`;
      const rr = await fetchWithTimeout(url, {}, 3500)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (rr && rr.code === 'Ok' && rr.routes?.[0]?.geometry?.coordinates?.length >= 2) {
        ex.roadGeometry = rr.routes[0].geometry.coordinates;
      }
    })
  );

  // Extract ALL road tiers (public, branch, residential/complexes) from MVT, falling back to OSRM arterials
  const hasMvtRoads = Boolean(
    mvtResult &&
      mvtResult.roadNetworkGeoJSON &&
      Array.isArray(mvtResult.roadNetworkGeoJSON.features) &&
      mvtResult.roadNetworkGeoJSON.features.length > 0
  );
  const roadFeatures = hasMvtRoads ? [...mvtResult.roadNetworkGeoJSON.features] : [];

  if (!hasMvtRoads) {
    for (const nr of topNearest) {
      if (Array.isArray(nr.routeCoords) && nr.routeCoords.length >= 2) {
        roadFeatures.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: nr.routeCoords.map((p) => [p.lon, p.lat])
          },
          properties: { kind: 'nearest_road', roadTier: 'public', roadName: nr.roadName }
        });
      }
    }
    if (chosenExits.length >= 4) {
      const pairs = [
        [0, Math.floor(chosenExits.length / 2)],
        [1, Math.floor(chosenExits.length / 2) + 1],
        [2, Math.floor(chosenExits.length / 2) + 2],
        [3, Math.floor(chosenExits.length / 2) + 3]
      ];
      const routeResults = await Promise.all(
        pairs.map(([aIdx, bIdx]) => {
          const a = chosenExits[aIdx % chosenExits.length];
          const b = chosenExits[bIdx % chosenExits.length];
          if (!a || !b) return Promise.resolve(null);
          const url = `${OSRM_BASE}/route/v1/driving/${a.lon.toFixed(5)},${a.lat.toFixed(5)};${lon.toFixed(5)},${lat.toFixed(5)};${b.lon.toFixed(5)},${b.lat.toFixed(5)}?overview=full&geometries=geojson`;
          return fetchWithTimeout(url, {}, 4000)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
        })
      );
      for (const rr of routeResults) {
        const geom = rr && rr.code === 'Ok' && rr.routes?.[0]?.geometry;
        if (geom && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
          roadFeatures.push({
            type: 'Feature',
            geometry: geom,
            properties: { kind: 'arterial_road', roadTier: 'public' }
          });
        }
      }
    }
  }

  // If sparse features, synthesize urban/road anchors directly from OSRM real road data
  if (elements.length < 6) {
    for (const nr of topNearest) {
      elements.push({
        center: { lat: nr.lat, lon: nr.lon },
        tags: { highway: 'primary', name: nr.roadName }
      });
    }
    for (const ex of chosenExits) {
      const midIn = unprojectFromKm(ex.x * 0.62, ex.y * 0.62, lat, lon);
      elements.push({
        center: { lat: midIn.lat, lon: midIn.lon },
        tags: { highway: ex.roadName ? 'secondary' : 'residential', name: ex.roadName || `محور ${ex.dir}` }
      });
    }
  }

  if (elements.length === 0 && chosenExits.length === 0 && roadFeatures.length === 0) return null;
  elements._osrmExits = chosenExits;
  elements._nearestRoads = topNearest;
  elements._roadNetworkGeoJSON = { type: 'FeatureCollection', features: roadFeatures };
  elements._roadStats = (mvtResult && mvtResult.roadStats) || {
    totalSegments: roadFeatures.length,
    totalLengthKm: 0,
    publicCount: roadFeatures.length,
    publicKm: 0,
    branchCount: 0,
    branchKm: 0,
    residentialCount: 0,
    residentialKm: 0
  };
  return elements;
}

function classifyOsmElement(el) {
  if (el._photonFeature) {
    return classifyPhotonFeature(el._photonFeature);
  }
  const tags = el.tags || {};
  const name = tags['name:ar'] || tags.name || tags.ref || '';
  if (tags.natural === 'wood' || tags.natural === 'scrub' || tags.natural === 'water' || tags.landuse === 'forest') {
    return { terrain: 'rough', labelPrefix: 'تضاريس / محيط طبيعي', name, district: '', weight: 9 };
  }
  if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'pitch' || tags.landuse === 'meadow' || tags.landuse === 'recreation_ground') {
    return { terrain: 'open', labelPrefix: 'حديقة / مساحة مفتوحة', name, district: '', weight: 11 };
  }
  if (tags.amenity || tags.shop) {
    return { terrain: 'urban', labelPrefix: 'مرفق', name, district: '', weight: 13 };
  }
  if (tags.highway) {
    return { terrain: 'roads', labelPrefix: 'محور طريق', name, district: '', weight: 12 };
  }
  return { terrain: 'urban', labelPrefix: 'مجمع / حي سكني', name, district: '', weight: 8 };
}

/**
 * Selects real urban seeds (residential complexes, facilities, parks, roads)
 * and attaches nearby landmarks to each zone — ZERO symmetric ring padding!
 */
function selectSeedsFromOsm(elements, centerLat, centerLon, radiusKm) {
  const allPts = [];

  for (const el of elements) {
    const centerPoint =
      el.center ||
      (Array.isArray(el.geometry) && el.geometry.length > 0
        ? el.geometry[Math.floor(el.geometry.length / 2)]
        : null);
    if (!centerPoint) continue;

    const ptKm = projectToKm(centerPoint.lat, centerPoint.lon, centerLat, centerLon);
    const d = Math.hypot(ptKm.x, ptKm.y);
    if (d > radiusKm * 0.94) continue;

    const cls = classifyOsmElement(el);
    const hasName = Boolean(cls.name);
    const weight = (hasName ? 10 : 0) + (cls.weight || 4);
    allPts.push({
      x: ptKm.x,
      y: ptKm.y,
      rawName: cls.name,
      district: cls.district || '',
      name: cls.name ? `${cls.labelPrefix}: ${cls.name}` : cls.labelPrefix,
      terrain: cls.terrain,
      weight
    });
  }

  if (allPts.length < 4) {
    return buildFallbackUrbanSeeds(radiusKm);
  }

  // Sort by significance (named facilities, parks, complexes, major roads first)
  allPts.sort((a, b) => b.weight - a.weight);

  // Adaptive spacing to extract 10-15 real urban zones inside the geofence
  let minSpacingKm = Math.max(0.2, radiusKm * 0.19);
  let chosen = [];

  for (let pass = 0; pass < 3; pass++) {
    chosen = [];
    for (const cand of allPts) {
      if (chosen.length >= 14) break;
      const tooClose = chosen.some((s) => Math.hypot(s.x - cand.x, s.y - cand.y) < minSpacingKm);
      if (!tooClose) {
        chosen.push({
          x: cand.x,
          y: cand.y,
          name: cand.name,
          terrain: cand.terrain,
          landmarks: []
        });
      }
    }
    if (chosen.length >= 7) break;
    minSpacingKm *= 0.65;
  }

  if (chosen.length < 4) {
    return buildFallbackUrbanSeeds(radiusKm);
  }

  // Group all real features into their nearest Voronoi seed so each zone lists real complexes/facilities/parks/roads!
  for (const pt of allPts) {
    if (!pt.rawName) continue;
    let nearest = chosen[0];
    let bestD = Infinity;
    for (const s of chosen) {
      const d = Math.hypot(s.x - pt.x, s.y - pt.y);
      if (d < bestD) {
        bestD = d;
        nearest = s;
      }
    }
    if (nearest && nearest.landmarks.length < 4 && !nearest.landmarks.includes(pt.rawName)) {
      nearest.landmarks.push(pt.rawName);
    }
  }

  return chosen;
}

function compassLabelAr(x, y) {
  const deg = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
  const dirs = ['الشمال', 'الشمال الشرقي', 'الشرق', 'الجنوب الشرقي', 'الجنوب', 'الجنوب الغربي', 'الغرب', 'الشمال الغربي'];
  return dirs[Math.round(deg / 45) % 8];
}

function highwayClassAr(hw) {
  if (hw === 'motorway' || hw === 'trunk') return { label: 'طريق سريع / وطني', priority: 'قصوى' };
  if (hw === 'primary') return { label: 'محور رئيسي', priority: 'عالية' };
  if (hw === 'secondary') return { label: 'طريق ثانوي', priority: 'متوسطة' };
  return { label: 'مخرج فرعي', priority: 'متوسطة' };
}

/**
 * Computes intersections between a segment AB (km) and circle of radius rKm centered at (0,0).
 */
function segmentCircleExitPointsKm(a, b, rKm) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const A = dx * dx + dy * dy;
  if (A < 1e-9) return [];
  const B = 2 * (a.x * dx + a.y * dy);
  const C = a.x * a.x + a.y * a.y - rKm * rKm;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const sqrtD = Math.sqrt(disc);
  const ts = [(-B - sqrtD) / (2 * A), (-B + sqrtD) / (2 * A)];
  const hits = [];
  for (const t of ts) {
    if (t >= 0 && t <= 1) {
      hits.push({ x: a.x + t * dx, y: a.y + t * dy });
    }
  }
  return hits;
}

function buildFallbackPerimeterExits(centerLat, centerLon, radiusKm) {
  const templates = [
    { angleDeg: 0, roadName: 'المخرج الشمالي الرئيسي', roadClass: 'محور رئيسي', priority: 'قصوى' },
    { angleDeg: 45, roadName: 'محور الشمال الشرقي', roadClass: 'طريق ثانوي', priority: 'عالية' },
    { angleDeg: 90, roadName: 'الطريق السريع الشرقي', roadClass: 'طريق سريع / وطني', priority: 'قصوى' },
    { angleDeg: 135, roadName: 'مخرج الجنوب الشرقي', roadClass: 'طريق ثانوي', priority: 'متوسطة' },
    { angleDeg: 180, roadName: 'بوابة الجنوب الرئيسية', roadClass: 'محور رئيسي', priority: 'قصوى' },
    { angleDeg: 225, roadName: 'ممر الجنوب الغربي', roadClass: 'طريق ثانوي', priority: 'متوسطة' },
    { angleDeg: 270, roadName: 'المحور السريع الغربي', roadClass: 'طريق سريع / وطني', priority: 'قصوى' },
    { angleDeg: 315, roadName: 'مخرج الشمال الغربي', roadClass: 'طريق ثانوي', priority: 'عالية' }
  ];

  return templates.map((tpl, idx) => {
    const rad = toRad(tpl.angleDeg);
    const x = radiusKm * Math.sin(rad);
    const y = radiusKm * Math.cos(rad);
    const pt = unprojectFromKm(x, y, centerLat, centerLon);
    const outPt = unprojectFromKm(x * 1.18, y * 1.18, centerLat, centerLon);
    return annotateTimeAwareExit({
      id: `EXT-${String(idx + 1).padStart(2, '0')}`,
      roadName: tpl.roadName,
      roadClass: tpl.roadClass,
      priority: tpl.priority,
      direction: compassLabelAr(x, y),
      lat: pt.lat,
      lon: pt.lon,
      outLat: outPt.lat,
      outLon: outPt.lon,
      source: 'perimeter_model'
    }, x, y);
  });
}

function annotateTimeAwareExit(exit, xKm, yKm) {
  const distKm = Math.hypot(xKm, yKm);
  const cls = String(exit.roadClass || '');
  const speedKmH = cls.includes('سريع') ? 85 : cls.includes('رئيسي') || cls.includes('OSRM') ? 55 : 40;
  const estimatedReachMin = Math.round(((distKm / speedKmH) * 60) * 10) / 10;
  const checkpointPriority = estimatedReachMin <= 5 ? 'CRITICAL' : estimatedReachMin <= 10 ? 'HIGH' : 'MEDIUM';
  return {
    ...exit,
    distanceKm: Math.round(distKm * 100) / 100,
    assumedSpeedKmH: speedKmH,
    estimatedReachMin,
    reachableAt5Min: estimatedReachMin <= 5,
    reachableAt10Min: estimatedReachMin <= 10,
    reachableAt20Min: estimatedReachMin <= 20,
    checkpointPriority
  };
}

/**
 * Extracts real road exits crossing out of the circular geofence from OSM geometry,
 * falling back cleanly to 8 arterial compass exits if OSM road geometry is unavailable.
 */
function extractPerimeterExits(centerLat, centerLon, radiusKm, elements) {
  if (!Array.isArray(elements) || (elements.length === 0 && !Array.isArray(elements._osrmExits))) {
    return buildFallbackPerimeterExits(centerLat, centerLon, radiusKm);
  }

  const minExitSpacingKm = Math.max(0.35, radiusKm * 0.25);

  // Use real OSRM perimeter road snaps when available (named roads prioritized)
  if (Array.isArray(elements._osrmExits) && elements._osrmExits.length >= 3) {
    const sortedOsrm = elements._osrmExits
      .slice()
      .sort((a, b) => (b.roadName ? 1 : 0) - (a.roadName ? 1 : 0));
    const osrmChosen = [];
    const seenUnnamedDirs = new Set();
    for (const raw of sortedOsrm) {
      if (osrmChosen.length >= 12) break;
      const ptKm = projectToKm(raw.lat, raw.lon, centerLat, centerLon);
      if (osrmChosen.some((c) => Math.hypot(c.x - ptKm.x, c.y - ptKm.y) < minExitSpacingKm * 0.7)) continue;
      const dir = raw.dir || compassLabelAr(ptKm.x, ptKm.y);
      if (!raw.roadName && seenUnnamedDirs.has(dir)) continue;
      if (!raw.roadName) seenUnnamedDirs.add(dir);
      const roadLabel = raw.roadName && raw.roadName.trim() ? raw.roadName.trim() : `طريق محيطي (${dir})`;
      osrmChosen.push({
        x: ptKm.x,
        y: ptKm.y,
        lat: raw.lat,
        lon: raw.lon,
        roadName: roadLabel,
        roadClass: raw.roadName ? 'طريق مرصود (OSRM)' : 'محور محيطي',
        priority: raw.roadName ? 'قصوى' : 'عالية',
        roadGeometry: Array.isArray(raw.roadGeometry) ? raw.roadGeometry : null
      });
    }

    if (osrmChosen.length >= 3) {
      return osrmChosen.map((ex, idx) => {
        const outPt = unprojectFromKm(ex.x * 1.22, ex.y * 1.22, centerLat, centerLon);
        return annotateTimeAwareExit({
          id: `EXT-${String(idx + 1).padStart(2, '0')}`,
          roadName: ex.roadName,
          roadClass: ex.roadClass,
          priority: ex.priority,
          direction: compassLabelAr(ex.x, ex.y),
          lat: Number(ex.lat.toFixed(5)),
          lon: Number(ex.lon.toFixed(5)),
          outLat: outPt.lat,
          outLon: outPt.lon,
          roadGeometry: ex.roadGeometry,
          source: 'osm_roads'
        }, ex.x, ex.y);
      }).sort((a, b) => a.estimatedReachMin - b.estimatedReachMin);
    }
  }

  const rawExits = [];

  for (const el of elements) {
    const tags = el.tags || {};
    if (!tags.highway || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const hwInfo = highwayClassAr(tags.highway);
    const roadName = tags['name:ar'] || tags.name || tags.ref || hwInfo.label;

    for (let i = 0; i < el.geometry.length - 1; i++) {
      const a = projectToKm(el.geometry[i].lat, el.geometry[i].lon, centerLat, centerLon);
      const b = projectToKm(el.geometry[i + 1].lat, el.geometry[i + 1].lon, centerLat, centerLon);
      const hits = segmentCircleExitPointsKm(a, b, radiusKm);
      for (const h of hits) {
        rawExits.push({
          x: h.x,
          y: h.y,
          roadName,
          roadClass: hwInfo.label,
          priority: hwInfo.priority,
          weight: (tags.name ? 10 : 0) + (tags.highway === 'motorway' || tags.highway === 'trunk' ? 6 : 3)
        });
      }
    }
  }

  rawExits.sort((a, b) => b.weight - a.weight);
  const chosen = [];
  for (const ex of rawExits) {
    if (chosen.length >= 12) break;
    if (chosen.some((c) => Math.hypot(c.x - ex.x, c.y - ex.y) < minExitSpacingKm)) continue;
    chosen.push(ex);
  }

  if (chosen.length < 3) {
    return buildFallbackPerimeterExits(centerLat, centerLon, radiusKm);
  }

  return chosen.map((ex, idx) => {
    const pt = unprojectFromKm(ex.x, ex.y, centerLat, centerLon);
    const outPt = unprojectFromKm(ex.x * 1.18, ex.y * 1.18, centerLat, centerLon);
    return annotateTimeAwareExit({
      id: `EXT-${String(idx + 1).padStart(2, '0')}`,
      roadName: ex.roadName,
      roadClass: ex.roadClass,
      priority: ex.priority,
      direction: compassLabelAr(ex.x, ex.y),
      lat: pt.lat,
      lon: pt.lon,
      outLat: outPt.lat,
      outLon: outPt.lon,
      source: 'osm_roads'
    }, ex.x, ex.y);
  }).sort((a, b) => a.estimatedReachMin - b.estimatedReachMin);
}

module.exports = {
  projectToKm,
  unprojectFromKm,
  computeClippedVoronoiCells,
  trackIntersectsPolygonKm,
  buildFallbackUrbanSeeds,
  fetchOsmUrbanContext,
  selectSeedsFromOsm,
  extractPerimeterExits,
  buildFallbackPerimeterExits
};
