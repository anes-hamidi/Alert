const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  runPerimeterPipeline,
  PerimeterEngineError
} = require('../services/pythonPerimeterEngine');

const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
const pythonProbe = spawnSync(PYTHON_BIN, ['--version'], { encoding: 'utf8' });
const skip = pythonProbe.status === 0 ? false : `Python interpreter not available (${PYTHON_BIN})`;

const EPICENTRE = { lat: 36.7538, lon: 3.0588 };
const RADIUS_KM = 2.5;

const ROADS = [
  {
    type: 'Feature',
    properties: { id: 'r-main', name: 'الطريق الرئيسي', tier: 'public' },
    geometry: {
      type: 'LineString',
      coordinates: [[3.03, 36.7538], [3.09, 36.7538]]
    }
  },
  {
    type: 'Feature',
    properties: { id: 'r-side', name: 'شارع فرعي', tier: 'residential' },
    geometry: {
      type: 'LineString',
      coordinates: [[3.0588, 36.73], [3.0588, 36.78]]
    }
  }
];

test('engine v2 radius override matches radiusKm and maps exits/sectors/road stats', { skip, timeout: 20000 }, async () => {
  const out = await runPerimeterPipeline({
    ageYears: 7,
    minutesElapsed: 30,
    epicentre: EPICENTRE,
    transportMode: 'foot',
    radiusKm: RADIUS_KM,
    roads: ROADS
  });

  assert.equal(out.radiusKm, RADIUS_KM);
  assert.equal(out.radiusSource, 'target');
  assert.ok(out.estimatedRadiusKm > 0, 'age/speed estimate should be kept as metadata');
  assert.equal(out.perimeterGeoJson.type, 'Polygon');
  const ring = out.perimeterGeoJson.coordinates[0];
  assert.ok(ring.length >= 20, 'perimeter ring should be drawable');
  assert.ok(Math.abs(ring[0][0]) < 180 && Math.abs(ring[0][1]) < 90, 'perimeter GeoJSON must be [lon, lat]');

  // Two roads crossing the circle twice each.
  assert.ok(out.boundaryCrossings.length >= 4, 'engine should detect boundary crossings');
  assert.ok(out.exits.length >= 3, 'boundary crossings must become operational exits');
  for (const exit of out.exits) {
    assert.match(exit.id, /^EXT-\d{2}$/);
    assert.equal(exit.source, 'python_engine');
    assert.ok(Number.isFinite(exit.lat) && Number.isFinite(exit.lon));
    assert.ok(Number.isFinite(exit.outLat) && Number.isFinite(exit.outLon));
    assert.ok(Number.isFinite(exit.bearing));
    assert.ok(exit.roadName);
    assert.ok(exit.direction);
    assert.ok(exit.checkpointPriority);
  }
  assert.ok(
    out.exits.some((e) => e.roadName === 'الطريق الرئيسي' && e.tier === 'public'),
    'public road names should be attached to exits'
  );

  assert.ok(out.searchSectors.length >= 1);
  for (const sector of out.searchSectors) {
    assert.match(sector.id, /^PS-\d{2}$/);
    assert.equal(sector.partitionSource, 'python_engine');
    assert.equal(sector.polygon[0].length, 2, 'sector polygon points are [lat, lon]');
    assert.ok(sector.polygon.length >= 5, 'sector wedge should contain a drawable ring');
    assert.ok(Number.isFinite(sector.seedX) && Number.isFinite(sector.seedY));
    assert.ok(Number.isFinite(sector.centerLat) && Number.isFinite(sector.centerLon));
  }

  assert.equal(out.roadStats.totalSegments, 2);
  assert.equal(out.roadStats.publicCount, 1);
  assert.equal(out.roadStats.residentialCount, 1);
  assert.ok(out.roadStats.publicKm > 0);
  assert.ok(out.roadStats.residentialKm > 0);
  assert.equal(out.roadStats.source, 'python_engine');
  assert.equal(out.roadStats.engine.radiusKm, RADIUS_KM);
  assert.equal(out.roadStats.engine.radiusSource, 'target');
  assert.ok(out.roadStats.engine.boundaryCrossingCount >= 4);
});

test('engine v2 uses the age estimate when no radius override is supplied', { skip, timeout: 20000 }, async () => {
  const out = await runPerimeterPipeline({
    ageYears: 7,
    minutesElapsed: 30,
    epicentre: EPICENTRE,
    transportMode: 'foot',
    roads: []
  });

  assert.equal(out.radiusSource, 'estimated');
  assert.ok(out.radiusKm >= 0.5);
  assert.ok(out.radiusKm === out.estimatedRadiusKm);
  assert.equal(out.exits.length, 0);
  assert.equal(out.roadStats.totalSegments, 0);
});

test('adapter rejects a radius outside the engine policy range', async () => {
  await assert.rejects(
    () => runPerimeterPipeline({
      ageYears: 7,
      minutesElapsed: 30,
      epicentre: EPICENTRE,
      radiusKm: 0.1,
      roads: []
    }),
    (err) => err instanceof PerimeterEngineError && err.kind === 'input'
  );
});
