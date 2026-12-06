/**
 * Full Road Network & Urban POI Extractor using OpenFreeMap MVT Vector Tiles.
 * Extracts ALL public/arterial roads, secondary/branch roads, and residential
 * complex streets & alleys inside a geofence in < 500 ms.
 */

const { VectorTile } = require('@mapbox/vector-tile');
const { PbfReader } = require('pbf');

let cachedTileTemplate = null;
let cachedAt = 0;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function quickDistKm(lat1, lon1, lat2, lon2) {
  const dy = (lat2 - lat1) * 110.574;
  const dx = (lon2 - lon1) * 111.32 * Math.cos(toRad(lat1));
  return Math.hypot(dx, dy);
}

function lineLengthKm(coords) {
  let len = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    len += quickDistKm(coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
  }
  return len;
}

function latLonToTileXY(lat, lon, z) {
  const n = Math.pow(2, z);
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = toRad(lat);
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

/**
 * Returns covering tile coordinates for (lat, lon, radiusKm), capped to <= 9 tiles.
 */
function getCoveringTiles(lat, lon, radiusKm) {
  const z = radiusKm > 7 ? 13 : 14;
  const dLat = radiusKm / 110.574;
  const dLon = radiusKm / (111.32 * Math.cos(toRad(lat)));

  const tl = latLonToTileXY(lat + dLat, lon - dLon, z);
  const br = latLonToTileXY(lat - dLat, lon + dLon, z);

  const tiles = [];
  for (let x = tl.x; x <= br.x; x++) {
    for (let y = tl.y; y <= br.y; y++) {
      tiles.push({ z, x, y });
    }
  }
  if (tiles.length <= 9) return tiles;

  // Fallback to z=13 if large radius produced > 9 tiles
  const z2 = 13;
  const tl2 = latLonToTileXY(lat + dLat, lon - dLon, z2);
  const br2 = latLonToTileXY(lat - dLat, lon + dLon, z2);
  const tiles2 = [];
  for (let x = tl2.x; x <= br2.x; x++) {
    for (let y = tl2.y; y <= br2.y; y++) {
      if (tiles2.length < 9) tiles2.push({ z: z2, x, y });
    }
  }
  return tiles2;
}

function classifyRoadTier(cls) {
  if (['motorway', 'trunk', 'primary'].includes(cls)) return 'public';
  if (['secondary', 'tertiary'].includes(cls)) return 'branch';
  if (['minor', 'service', 'path', 'track'].includes(cls)) return 'residential';
  return null;
}

async function getOpenFreeMapTemplate() {
  const now = Date.now();
  if (cachedTileTemplate && now - cachedAt < 3600 * 1000) {
    return cachedTileTemplate;
  }
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 3500);
  try {
    const res = await fetch('https://tiles.openfreemap.org/planet', { signal: c.signal });
    if (!res.ok) return null;
    const tj = await res.json();
    if (Array.isArray(tj.tiles) && tj.tiles[0]) {
      cachedTileTemplate = tj.tiles[0];
      cachedAt = now;
      return cachedTileTemplate;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function extractLinesFromGeometry(geom) {
  if (!geom) return [];
  if (geom.type === 'LineString' && Array.isArray(geom.coordinates)) return [geom.coordinates];
  if (geom.type === 'MultiLineString' && Array.isArray(geom.coordinates)) return geom.coordinates;
  return [];
}

/**
 * Extracts ALL public, branch, and residential complex roads + POIs inside (lat, lon, radiusKm).
 */
async function extractAllRoadsAndPoisFromMvt(lat, lon, radiusKm) {
  const template = await getOpenFreeMapTemplate();
  if (!template) return null;

  const tiles = getCoveringTiles(lat, lon, radiusKm);
  const fetched = await Promise.all(
    tiles.map(async ({ z, x, y }) => {
      const url = template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4500);
      try {
        const res = await fetch(url, { signal: c.signal });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        return { z, x, y, vt: new VectorTile(new PbfReader(buf)) };
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    })
  );

  const validTiles = fetched.filter(Boolean);
  if (validTiles.length === 0) return null;

  const maxDistKm = radiusKm * 1.06;
  const roadFeatures = [];
  const osmElements = [];
  const seenPoiKeys = new Set();

  const stats = {
    totalSegments: 0,
    totalLengthKm: 0,
    publicCount: 0,
    publicKm: 0,
    branchCount: 0,
    branchKm: 0,
    residentialCount: 0,
    residentialKm: 0
  };

  for (const tile of validTiles) {
    const { z, x, y, vt } = tile;

    // 1. Extract ALL roads (public, branch, residential/complexes)
    const transLayer = vt.layers.transportation;
    if (transLayer) {
      for (let i = 0; i < transLayer.length; i++) {
        const feat = transLayer.feature(i);
        const cls = feat.properties.class || '';
        const tier = classifyRoadTier(cls);
        if (!tier) continue;

        const geo = feat.toGeoJSON(x, y, z);
        const lines = extractLinesFromGeometry(geo.geometry);

        for (const coords of lines) {
          if (coords.length < 2) continue;
          const mid = coords[Math.floor(coords.length / 2)];
          const start = coords[0];
          const end = coords[coords.length - 1];
          const inZone =
            quickDistKm(lat, lon, mid[1], mid[0]) <= maxDistKm ||
            quickDistKm(lat, lon, start[1], start[0]) <= maxDistKm ||
            quickDistKm(lat, lon, end[1], end[0]) <= maxDistKm;
          if (!inZone) continue;

          const segKm = lineLengthKm(coords);
          roadFeatures.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: coords },
            properties: {
              roadTier: tier,
              roadClass: cls
            }
          });

          stats.totalSegments += 1;
          stats.totalLengthKm += segKm;
          if (tier === 'public') {
            stats.publicCount += 1;
            stats.publicKm += segKm;
          } else if (tier === 'branch') {
            stats.branchCount += 1;
            stats.branchKm += segKm;
          } else {
            stats.residentialCount += 1;
            stats.residentialKm += segKm;
          }
        }
      }
    }

    // 2. Extract named streets from transportation_name for urban zoning
    const nameLayer = vt.layers.transportation_name;
    if (nameLayer) {
      for (let i = 0; i < nameLayer.length; i++) {
        const feat = nameLayer.feature(i);
        const name = feat.properties['name:ar'] || feat.properties.name;
        const cls = feat.properties.class || '';
        const tier = classifyRoadTier(cls);
        if (!name || !tier) continue;
        const geo = feat.toGeoJSON(x, y, z);
        const lines = extractLinesFromGeometry(geo.geometry);
        if (lines.length === 0 || lines[0].length === 0) continue;
        const mid = lines[0][Math.floor(lines[0].length / 2)];
        if (quickDistKm(lat, lon, mid[1], mid[0]) > maxDistKm) continue;
        const key = `road:${name}`;
        if (seenPoiKeys.has(key)) continue;
        seenPoiKeys.add(key);
        osmElements.push({
          center: { lat: Number(mid[1].toFixed(5)), lon: Number(mid[0].toFixed(5)) },
          tags: {
            highway: tier === 'public' ? 'primary' : tier === 'branch' ? 'secondary' : 'residential',
            name
          }
        });
      }
    }

    // 3. Extract POIs (schools, mosques, hospitals, parks, residential complexes)
    const poiLayer = vt.layers.poi;
    if (poiLayer) {
      for (let i = 0; i < poiLayer.length; i++) {
        const feat = poiLayer.feature(i);
        const name = feat.properties['name:ar'] || feat.properties.name;
        if (!name) continue;
        const geo = feat.toGeoJSON(x, y, z);
        const coords = geo.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        if (quickDistKm(lat, lon, coords[1], coords[0]) > maxDistKm) continue;

        const cls = feat.properties.class || '';
        const sub = feat.properties.subclass || '';
        const key = `poi:${name}`;
        if (seenPoiKeys.has(key)) continue;
        seenPoiKeys.add(key);

        const tags = { name };
        if (['park', 'garden', 'pitch', 'stadium', 'playground'].includes(cls) || ['park', 'garden'].includes(sub)) {
          tags.leisure = 'park';
        } else if (['wood', 'forest', 'wetland'].includes(cls)) {
          tags.natural = 'wood';
        } else {
          tags.amenity = cls || sub || 'facility';
        }

        osmElements.push({
          center: { lat: Number(coords[1].toFixed(5)), lon: Number(coords[0].toFixed(5)) },
          tags
        });
      }
    }

    // 4. Extract Landuse (residential complexes, parks, forests)
    const luLayer = vt.layers.landuse;
    if (luLayer) {
      for (let i = 0; i < luLayer.length; i++) {
        const feat = luLayer.feature(i);
        const cls = feat.properties.class || '';
        if (!['residential', 'commercial', 'park', 'forest', 'grass', 'cemetery'].includes(cls)) continue;
        const geo = feat.toGeoJSON(x, y, z);
        const ring = geo.geometry?.type === 'Polygon' ? geo.geometry.coordinates[0] : null;
        if (!Array.isArray(ring) || ring.length === 0) continue;
        const pt = ring[0];
        if (quickDistKm(lat, lon, pt[1], pt[0]) > maxDistKm) continue;

        const tags = {};
        if (cls === 'park' || cls === 'grass') tags.leisure = 'park';
        else if (cls === 'forest') tags.landuse = 'forest';
        else tags.landuse = cls;

        osmElements.push({
          center: { lat: Number(pt[1].toFixed(5)), lon: Number(pt[0].toFixed(5)) },
          tags
        });
      }
    }
  }

  // Cap features nicely if ultra-dense (> 1800 segments) prioritizing public -> branch -> residential
  let finalRoadFeatures = roadFeatures;
  if (roadFeatures.length > 1800) {
    const pub = roadFeatures.filter((f) => f.properties.roadTier === 'public');
    const br = roadFeatures.filter((f) => f.properties.roadTier === 'branch');
    const res = roadFeatures.filter((f) => f.properties.roadTier === 'residential');
    finalRoadFeatures = [...pub, ...br, ...res].slice(0, 1800);
  }

  return {
    roadNetworkGeoJSON: { type: 'FeatureCollection', features: finalRoadFeatures },
    roadStats: {
      totalSegments: stats.totalSegments,
      totalLengthKm: Math.round(stats.totalLengthKm * 10) / 10,
      publicCount: stats.publicCount,
      publicKm: Math.round(stats.publicKm * 10) / 10,
      branchCount: stats.branchCount,
      branchKm: Math.round(stats.branchKm * 10) / 10,
      residentialCount: stats.residentialCount,
      residentialKm: Math.round(stats.residentialKm * 10) / 10
    },
    osmElements
  };
}

module.exports = {
  classifyRoadTier,
  getCoveringTiles,
  extractAllRoadsAndPoisFromMvt
};
