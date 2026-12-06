/**
 * Real-Road Snapping & Route Tracing using OSRM (Foot / Driving profiles).
 * Converts sparse waypoints into real Algerian street paths or snaps noisy GPS traces
 * onto underlying OpenStreetMap roads, with graceful direct-GPS fallback.
 */

const OSRM_BASE = process.env.OSRM_URL || 'https://router.project-osrm.org';

function approxDistKm(a, b) {
  const dLat = (a.lat - b.lat) * 110.574;
  const dLon = (a.lon - b.lon) * 111.32 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

/**
 * Snaps a list of {lat, lon} waypoints/breadcrumbs to real roads via OSRM.
 * @param {Array<{lat: number, lon: number, ts?: string}>} points
 * @param {'foot'|'driving'} profile
 */
async function snapTrackToRealRoads(points, profile = 'foot') {
  if (!Array.isArray(points) || points.length < 2) {
    return { snappedPoints: points || [], source: 'direct_gps' };
  }

  // Determine whether points are sparse waypoints (use /route) or dense GPS breadcrumbs (use /match)
  let totalGapKm = 0;
  for (let i = 0; i < points.length - 1; i++) {
    totalGapKm += approxDistKm(points[i], points[i + 1]);
  }
  const avgGapKm = totalGapKm / (points.length - 1);
  const useRoute = points.length <= 12 && avgGapKm > 0.12;

  const coordStr = points.map((p) => `${Number(p.lon).toFixed(5)},${Number(p.lat).toFixed(5)}`).join(';');
  const service = useRoute ? 'route' : 'match';
  const endpoint = `${OSRM_BASE}/${service}/v1/${profile}/${coordStr}?overview=full&geometries=geojson`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) return { snappedPoints: points, source: 'direct_gps' };
    const data = await res.json();
    if (data.code !== 'Ok') return { snappedPoints: points, source: 'direct_gps' };

    let coords = [];
    if (useRoute && Array.isArray(data.routes) && data.routes[0]?.geometry?.coordinates) {
      coords = data.routes[0].geometry.coordinates;
    } else if (!useRoute && Array.isArray(data.matchings)) {
      for (const m of data.matchings) {
        if (Array.isArray(m.geometry?.coordinates)) {
          coords.push(...m.geometry.coordinates);
        }
      }
    }

    if (coords.length < 2) {
      return { snappedPoints: points, source: 'direct_gps' };
    }

    const nowIso = new Date().toISOString();
    const snappedPoints = coords.map(([lon, lat]) => ({
      lat: Number(lat.toFixed(5)),
      lon: Number(lon.toFixed(5)),
      ts: nowIso
    }));

    return {
      snappedPoints,
      source: useRoute ? 'osrm_route' : 'osrm_match'
    };
  } catch {
    return { snappedPoints: points, source: 'direct_gps' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  snapTrackToRealRoads
};
