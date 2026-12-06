/**
 * Privacy-Preserving Targeting:
 * - Quantizes device coordinates to coarse precision (~2 km grid) or 5-char geohash (~4.9 km)
 * - Devices subscribe to wilaya:<code > and gh:<geohash5> topics and evaluate final distance locally
 * - Server fallback targets armed devices via fresh last_location (within TTL) OR home_wilaya match
 */

const { encodeGeohash } = require('./geohash');
const { findNearestWilaya } = require('./algeriaGeo');
const { evaluateGeofence } = require('./geofence');

function quantizeCoarseLocation(lat, lon, stepDeg = 0.02) {
  const qLat = Math.round(Number(lat) / stepDeg) * stepDeg;
  const qLon = Math.round(Number(lon) / stepDeg) * stepDeg;
  return {
    lat: Number(qLat.toFixed(4)),
    lon: Number(qLon.toFixed(4)),
    geohash5: encodeGeohash(lat, lon, 5),
    geohash4: encodeGeohash(lat, lon, 4),
    wilayaCode: findNearestWilaya(lat, lon).code
  };
}

function buildTopicsForAlert(alert) {
  const wilaya = alert.wilayaCode || findNearestWilaya(alert.lat, alert.lon).code;
  const topics = new Set([`wilaya:${wilaya}`, `gh:${encodeGeohash(alert.lat, alert.lon, 5)}`]);
  const rKm = Number(alert.radiusKm) || 5;
  const dLat = rKm / 110.574;
  const dLon = rKm / (111.32 * Math.cos((alert.lat * Math.PI) / 180));

  for (let i = 0; i < 8; i++) {
    const ang = (2 * Math.PI * i) / 8;
    const pLat = alert.lat + dLat * Math.sin(ang);
    const pLon = alert.lon + dLon * Math.cos(ang);
    topics.add(`gh:${encodeGeohash(pLat, pLon, 5)}`);
    topics.add(`wilaya:${findNearestWilaya(pLat, pLon).code}`);
  }
  return Array.from(topics);
}

function selectTargetDevicesFallback(devices, alert, { locationTtlHours = 24, nowMs = Date.now() } = {}) {
  const ttlMs = locationTtlHours * 3600 * 1000;
  const alertWilaya = alert.wilayaCode || findNearestWilaya(alert.lat, alert.lon).code;
  const alertTopics = new Set(buildTopicsForAlert(alert));

  const matched = [];
  for (const dev of devices) {
    if (dev.armed === false) continue;

    // 1. Topic subscription match (privacy-preserving mode)
    if (Array.isArray(dev.topics) && dev.topics.some((t) => alertTopics.has(t))) {
      matched.push({ ...dev, matchReason: 'topic_subscription' });
      continue;
    }

    // 2. Fresh last_location TTL check
    const lastSeenMs = dev.lastLocationAt ? new Date(dev.lastLocationAt).getTime() : 0;
    const isFresh = Number.isFinite(lastSeenMs) && lastSeenMs > 0 && nowMs - lastSeenMs <= ttlMs;
    if (isFresh && Number.isFinite(Number(dev.lat)) && Number.isFinite(Number(dev.lon))) {
      const geo = evaluateGeofence({ lat: dev.lat, lon: dev.lon }, alert);
      if (geo.inside) {
        matched.push({ ...dev, distanceKm: geo.distanceKm, matchReason: 'fresh_location' });
        continue;
      }
    }

    // 3. Stale or missing location -> fallback to home_wilaya
    if (dev.homeWilaya && dev.homeWilaya === alertWilaya) {
      matched.push({ ...dev, matchReason: 'home_wilaya_fallback' });
    }
  }
  return matched;
}

module.exports = {
  quantizeCoarseLocation,
  buildTopicsForAlert,
  selectTargetDevicesFallback
};
