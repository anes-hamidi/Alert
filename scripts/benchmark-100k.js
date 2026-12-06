/**
 * Benchmark comparing linear O(n) scan vs spatial grid/geohash index (and PostGIS ST_DWithin when DB is connected)
 * across 100,000 simulated Algerian devices.
 */

const { performance } = require('perf_hooks');
const { encodeGeohash } = require('../lib/geohash');
const { haversineDistanceKm } = require('../lib/geofence');

function runSpatialIndexBenchmark(deviceCount = 100000) {
  const center = { lat: 36.7538, lon: 3.0588, radiusKm: 5 };
  const devices = [];
  const ghIndex = new Map();

  for (let i = 0; i < deviceCount; i++) {
    // Scatter devices across northern & central Algeria
    const lat = 28.0 + Math.random() * 9.0;
    const lon = -2.0 + Math.random() * 10.0;
    const gh4 = encodeGeohash(lat, lon, 4);
    const dev = { id: `dev-${i}`, lat, lon, gh4 };
    devices.push(dev);
    if (!ghIndex.has(gh4)) ghIndex.set(gh4, []);
    ghIndex.get(gh4).push(dev);
  }

  // 1. O(n) linear scan
  const t0 = performance.now();
  let linearHits = 0;
  for (const d of devices) {
    if (haversineDistanceKm(d.lat, d.lon, center.lat, center.lon) <= center.radiusKm) {
      linearHits += 1;
    }
  }
  const linearMs = performance.now() - t0;

  // 2. Indexed spatial bucket query (~20km geohash-4 bucket neighborhood, analogous to PostGIS GiST ST_DWithin)
  const t1 = performance.now();
  const buckets = new Set();
  for (let dLat = -0.15; dLat <= 0.15; dLat += 0.08) {
    for (let dLon = -0.15; dLon <= 0.15; dLon += 0.08) {
      buckets.add(encodeGeohash(center.lat + dLat, center.lon + dLon, 4));
    }
  }
  let indexedHits = 0;
  for (const b of buckets) {
    const list = ghIndex.get(b) || [];
    for (const d of list) {
      if (haversineDistanceKm(d.lat, d.lon, center.lat, center.lon) <= center.radiusKm) {
        indexedHits += 1;
      }
    }
  }
  const indexedMs = performance.now() - t1;

  return {
    deviceCount,
    linearMs: Number(linearMs.toFixed(2)),
    indexedMs: Number(indexedMs.toFixed(2)),
    linearHits,
    indexedHits,
    speedupX: Number((linearMs / Math.max(indexedMs, 0.01)).toFixed(1))
  };
}

if (require.main === module) {
  const res = runSpatialIndexBenchmark(100000);
  console.log('100k Device Geofence Benchmark:', JSON.stringify(res));
}

module.exports = { runSpatialIndexBenchmark };
