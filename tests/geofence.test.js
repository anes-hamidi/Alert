const test = require('node:test');
const assert = require('node:assert/strict');
const {
  haversineDistanceKm,
  evaluateGeofence,
  partitionDevicesByGeofence,
  generateSearchSectors,
  evaluateSearchCoverage
} = require('../lib/geofence');
const { selectSeedsFromOsm, extractPerimeterExits } = require('../lib/urbanPartition');
const { classifyRoadTier, getCoveringTiles } = require('../lib/mvtRoads');
const { ALGERIA_WILAYAS, isInsideAlgeria, findNearestWilaya } = require('../lib/algeriaGeo');
const { buildCapXml } = require('../lib/cap');

test('haversineDistanceKm returns ~0 for identical coordinates', () => {
  const dist = haversineDistanceKm(36.7538, 3.0588, 36.7538, 3.0588);
  assert.equal(dist, 0);
});

test('evaluateGeofence accurately detects inside vs outside points', () => {
  const fence = { lat: 36.7538, lon: 3.0588, radiusKm: 5 };
  const inside = evaluateGeofence({ lat: 36.76, lon: 3.05 }, fence);
  const outside = evaluateGeofence({ lat: 36.645, lon: 3.185 }, fence);

  assert.equal(inside.inside, true);
  assert.ok(inside.distanceKm < 2);
  assert.equal(outside.inside, false);
  assert.ok(outside.distanceKm > 10);
});

test('partitionDevicesByGeofence splits devices cleanly', () => {
  const devices = [
    { id: 'in-1', lat: 36.758, lon: 3.052 },
    { id: 'out-1', lat: 36.645, lon: 3.185 }
  ];
  const result = partitionDevicesByGeofence(devices, { lat: 36.7538, lon: 3.0588, radiusKm: 5 });
  assert.equal(result.inside.length, 1);
  assert.equal(result.outside.length, 1);
  assert.equal(result.inside[0].id, 'in-1');
  assert.equal(result.outside[0].id, 'out-1');
});

test('buildCapXml generates valid OASIS CAP v1.2 XML with circle area', () => {
  const xml = buildCapXml({
    id: 'ALERT-TEST-1',
    childName: 'يوسف أمين',
    age: 7,
    description: 'يرتدي قميصاً أزرق',
    clothing: 'قميص أزرق وحذاء رياضي أبيض',
    areaName: 'ساحة أول ماي',
    contactPhone: '104',
    urgency: 'CRITICAL',
    status: 'ACTIVE',
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 5,
    createdAt: '2026-12-05T00:00:00.000Z'
  });

  assert.ok(xml.includes('urn:oasis:names:tc:emergency:cap:1.2'));
  assert.ok(xml.includes('<msgType>Alert</msgType>'));
  assert.ok(xml.includes('<circle>36.75380,3.05880 5.00</circle>'));
  assert.ok(xml.includes('يوسف أمين'));
});

test('generateSearchSectors builds gap-free urban polygons summing to circle area', () => {
  const radiusKm = 5;
  const sectors = generateSearchSectors(36.7538, 3.0588, radiusKm);
  assert.ok(sectors.length >= 10);
  for (const s of sectors) {
    assert.ok(Array.isArray(s.polygon) && s.polygon.length >= 3);
    assert.ok(s.areaKm2 > 0);
    assert.ok(s.zoneName && s.terrainLabel);
  }

  const totalArea = sectors.reduce((acc, s) => acc + s.areaKm2, 0);
  const expectedCircleArea = Math.PI * radiusKm * radiusKm;
  assert.ok(Math.abs(totalArea - expectedCircleArea) / expectedCircleArea < 0.03);
});

test('selectSeedsFromOsm prioritizes named OSM roads and landuse blocks', () => {
  const mockOsm = [
    { center: { lat: 36.754, lon: 3.059 }, tags: { highway: 'primary', name: 'شارع حسيبة بن بوعلي' } },
    { center: { lat: 36.768, lon: 3.071 }, tags: { leisure: 'park', name: 'حديقة التجارب' } },
    { center: { lat: 36.739, lon: 3.042 }, tags: { landuse: 'residential', name: 'حي المرادية' } },
    { center: { lat: 36.748, lon: 3.081 }, tags: { amenity: 'school', name: 'مدرسة الأبيار' } }
  ];
  const seeds = selectSeedsFromOsm(mockOsm, 36.7538, 3.0588, 5);
  assert.ok(seeds.some((s) => s.name.includes('شارع حسيبة بن بوعلي') && s.terrain === 'roads'));
  assert.ok(seeds.some((s) => s.name.includes('حديقة التجارب') && s.terrain === 'open'));
  assert.ok(seeds.some((s) => s.name.includes('مدرسة الأبيار') && s.terrain === 'urban'));
});

test('evaluateSearchCoverage tracks covered vs remaining urban polygon zones', () => {
  const alert = {
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 5,
    tracks: [
      {
        id: 'TRK-1',
        teamName: 'فرقة أ',
        points: [
          { lat: 36.7538, lon: 3.0388 },
          { lat: 36.7538, lon: 3.0788 }
        ]
      }
    ],
    clearedSectors: []
  };

  const cov = evaluateSearchCoverage(alert);
  assert.ok(cov.visitedCount > 0 || cov.clearedCount > 0);
  assert.ok(cov.remainingCount > 0);
  assert.equal(cov.clearedCount + cov.remainingCount, cov.totalSectors);
  assert.ok(cov.coveragePercent > 0 && cov.coveragePercent < 100);
  assert.ok(cov.totalTrackDistanceKm > 2);
});

test('extractPerimeterExits locates real OSM road crossings on the geofence perimeter', () => {
  const mockHighways = [
    {
      tags: { highway: 'primary', name: 'الطريق الوطني رقم 1' },
      geometry: [
        { lat: 36.7538, lon: 3.0588 },
        { lat: 36.82, lon: 3.0588 }
      ]
    },
    {
      tags: { highway: 'motorway', name: 'الطريق السريع شرق' },
      geometry: [
        { lat: 36.7538, lon: 3.0588 },
        { lat: 36.7538, lon: 3.15 }
      ]
    },
    {
      tags: { highway: 'secondary', name: 'محور الجنوب' },
      geometry: [
        { lat: 36.7538, lon: 3.0588 },
        { lat: 36.68, lon: 3.0588 }
      ]
    }
  ];

  const exits = extractPerimeterExits(36.7538, 3.0588, 3, mockHighways);
  assert.equal(exits.length, 3);
  assert.equal(exits[0].source, 'osm_roads');
  assert.ok(exits.some((e) => e.roadName.includes('الطريق الوطني رقم 1') && e.direction === 'الشمال'));
  assert.ok(exits.some((e) => e.roadName.includes('الطريق السريع شرق') && e.direction === 'الشرق'));

  const mockOsrmElements = [];
  mockOsrmElements._osrmExits = [
    { lat: 36.78, lon: 3.0588, roadName: 'Rue Test Nord', roadGeometry: [[3.0588, 36.77], [3.0588, 36.78], [3.0588, 36.79]] },
    { lat: 36.7538, lon: 3.09, roadName: 'Avenue Est', roadGeometry: [[3.08, 36.7538], [3.09, 36.7538], [3.1, 36.7538]] },
    { lat: 36.72, lon: 3.0588, roadName: 'Route Sud', roadGeometry: [[3.0588, 36.73], [3.0588, 36.72], [3.0588, 36.71]] }
  ];
  const osrmExits = extractPerimeterExits(36.7538, 3.0588, 3, mockOsrmElements);
  assert.equal(osrmExits.length, 3);
  assert.ok(Array.isArray(osrmExits[0].roadGeometry) && osrmExits[0].roadGeometry.length === 3);
});

test('algeriaGeo validates 58 wilayas, national bounds, and Turf corridor coverage', () => {
  assert.equal(ALGERIA_WILAYAS.length, 58);
  assert.equal(isInsideAlgeria(36.7538, 3.0588), true);
  assert.equal(isInsideAlgeria(48.8566, 2.3522), false); // Paris outside Algeria

  const nearest = findNearestWilaya(35.6971, -0.6308);
  assert.equal(nearest.code, '31');
  assert.equal(nearest.name, 'وهران');

  const cov = evaluateSearchCoverage({
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 4,
    tracks: [
      {
        id: 'T1',
        points: [
          { lat: 36.75, lon: 3.04 },
          { lat: 36.76, lon: 3.07 }
        ]
      }
    ]
  });
  assert.ok(cov.corridorGeoJSON);
  assert.ok(cov.corridorAreaKm2 > 0.2);
});

test('mvtRoads classifies public, branch, and residential complex road tiers and bounds covering tiles', () => {
  assert.equal(classifyRoadTier('motorway'), 'public');
  assert.equal(classifyRoadTier('trunk'), 'public');
  assert.equal(classifyRoadTier('primary'), 'public');

  assert.equal(classifyRoadTier('secondary'), 'branch');
  assert.equal(classifyRoadTier('tertiary'), 'branch');

  assert.equal(classifyRoadTier('minor'), 'residential');
  assert.equal(classifyRoadTier('service'), 'residential');
  assert.equal(classifyRoadTier('path'), 'residential');
  assert.equal(classifyRoadTier('track'), 'residential');

  assert.equal(classifyRoadTier('ferry'), null);

  const tiles1 = getCoveringTiles(36.7538, 3.0588, 1);
  assert.ok(Array.isArray(tiles1) && tiles1.length >= 1 && tiles1.length <= 9);
  assert.equal(tiles1[0].z, 14);

  const tiles3 = getCoveringTiles(36.7538, 3.0588, 3);
  assert.ok(Array.isArray(tiles3) && tiles3.length >= 1 && tiles3.length <= 9);
  assert.ok(tiles3[0].z === 13 || tiles3[0].z === 14);

  const tiles10 = getCoveringTiles(36.7538, 3.0588, 10);
  assert.ok(Array.isArray(tiles10) && tiles10.length >= 1 && tiles10.length <= 9);
  assert.equal(tiles10[0].z, 13);
});
