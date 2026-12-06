const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { computeCorridorBufferKm, evaluateSearchCoverage } = require('../lib/geofence');
const { buildFallbackPerimeterExits } = require('../lib/urbanPartition');
const { sanitizeSightingText, processIncomingSighting } = require('../lib/sightings');
const { buildCapXml, buildCellBroadcastText, validateCapXml } = require('../lib/cap');

test('Phase 2: visited vs cleared threshold (85%), incremental corridor cache, mode/terrain/accuracy width, and probability weights', () => {
  // Mode/terrain/accuracy corridor widths
  const footUrban = computeCorridorBufferKm({ mode: 'foot', terrain: 'urban', gpsAccuracyM: 10 });
  const vehicleOpen = computeCorridorBufferKm({ mode: 'vehicle', terrain: 'open', gpsAccuracyM: 40 });
  assert.ok(footUrban < vehicleOpen);

  const cache = {};
  const alert = {
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 2,
    age: 5,
    lastSeenBearingDeg: 45,
    _corridorCache: cache,
    tracks: [
      {
        id: 'T1',
        mode: 'foot',
        terrain: 'urban',
        gpsAccuracyM: 8,
        points: [
          { lat: 36.7538, lon: 3.0588 },
          { lat: 36.759, lon: 3.062 }
        ]
      }
    ],
    clearedSectors: [],
    clearedSectorMeta: {}
  };

  // Single narrow foot pass visits sector(s) WITHOUT marking them cleared (< 85%)
  const cov1 = evaluateSearchCoverage(alert);
  assert.ok(cov1.visitedCount >= 1);
  assert.equal(cov1.clearedCount, 0);
  const visitedSec = cov1.sectors.find((s) => s.status === 'visited');
  assert.ok(visitedSec);
  assert.ok(visitedSec.coverageRatio < 0.85);

  // Manual clearing records user + timestamp
  alert.clearedSectors = ['Z-01'];
  alert.clearedSectorMeta['Z-01'] = { clearedBy: 'op-123', clearedAt: '2026-12-06T12:00:00Z' };
  alert.tracks.push({
    id: 'T2',
    mode: 'drone',
    terrain: 'open',
    gpsAccuracyM: 15,
    points: [
      { lat: 36.75, lon: 3.05 },
      { lat: 36.746, lon: 3.055 }
    ]
  });

  // Incremental cache advances cleanly to 2 tracks
  const cov2 = evaluateSearchCoverage(alert);
  assert.equal(cache.processedCount, 2);
  const z1 = cov2.sectors.find((s) => s.id === 'Z-01');
  assert.equal(z1.status, 'cleared');
  assert.equal(z1.clearedBy, 'op-123');
  assert.equal(z1.clearedAt, '2026-12-06T12:00:00Z');

  // Probability weighting ranks remaining sectors
  assert.ok(cov2.remainingSectors.every((s) => typeof s.probabilityScore === 'number' && s.priorityRank >= 1));
  for (let i = 0; i < cov2.remainingSectors.length - 1; i++) {
    assert.ok(cov2.remainingSectors[i].probabilityScore >= cov2.remainingSectors[i + 1].probabilityScore);
  }
});

test('Phase 2: time-aware exits compute reachability at T+5, +10, +20 minutes and checkpoint priority', () => {
  const exits3 = buildFallbackPerimeterExits(36.7538, 3.0588, 3);
  assert.equal(exits3.length, 8);
  for (const ex of exits3) {
    assert.equal(typeof ex.estimatedReachMin, 'number');
    assert.equal(typeof ex.reachableAt5Min, 'boolean');
    assert.equal(typeof ex.reachableAt10Min, 'boolean');
    assert.equal(typeof ex.reachableAt20Min, 'boolean');
    assert.ok(['CRITICAL', 'HIGH', 'MEDIUM'].includes(ex.checkpointPriority));
  }
  assert.ok(exits3.some((e) => e.reachableAt5Min));
});

test('Phase 2: sightings deduplication, clustering, sanitization, trust level, and anti-abuse hooks', () => {
  const dirty = sanitizeSightingText('<script>alert(1)</script> شوهد قرب <b>المحطة</b>\u0000');
  assert.equal(dirty.includes('<script>'), false);
  assert.ok(dirty.includes('شوهد قرب المحطة'));

  const alert = { id: 'A-1', lat: 36.7538, lon: 3.0588, radiusKm: 5 };

  // Anti-abuse blocks missing CAPTCHA when required
  assert.throws(
    () =>
      processIncomingSighting({
        alert,
        lat: 36.755,
        lon: 3.06,
        notes: 'رأيت الطفل',
        antiAbuseOptions: { requireCaptcha: true, captchaToken: '' }
      }),
    (err) => err.code === 'CAPTCHA_REQUIRED'
  );

  // Responder sighting has higher confidence than unverified citizen
  const s1 = processIncomingSighting({
    alert,
    lat: 36.755,
    lon: 3.06,
    notes: 'شوهد يرتدي سترة حمراء قرب محطة الحافلات',
    userRole: 'authority_operator'
  });
  assert.equal(s1.reporterTrustLevel, 'verified_responder');
  assert.ok(s1.confidenceScore >= 0.9);

  // Nearby repeat report within 150m clusters together
  const s2 = processIncomingSighting({
    alert,
    lat: 36.7554,
    lon: 3.0602,
    notes: 'نفس المكان قرب المحطة',
    userRole: 'public',
    existingSightings: [s1]
  });
  assert.equal(s2.isDuplicateInCluster, true);
  assert.equal(s2.clusterId, s1.clusterId);
  assert.equal(s2.corroborationCount, 2);
});

test('Phase 2: OASIS CAP 1.2 validation, Exercise status for drills, Update/Cancel references, XML-DSig, GSM-7 & UCS-2 lengths', () => {
  const baseAlert = {
    id: 'ALERT-CAP-01',
    childName: 'آدم بن علي',
    age: 7,
    description: 'شعر أسود',
    clothing: 'سترة حمراء',
    areaName: 'الجزائر الوسطى',
    lastSeenTime: '12:00',
    contactPhone: '104',
    urgency: 'CRITICAL',
    isDrill: false,
    status: 'ACTIVE',
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 5,
    createdAt: '2026-12-06T12:00:00.000Z',
    updatedAt: '2026-12-06T12:05:00.000Z'
  };

  // Sign with real generated RSA keypair
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const alertXml = buildCapXml(baseAlert, { signingKey: pem });
  assert.equal(validateCapXml(alertXml).valid, true);
  assert.ok(alertXml.includes('<status>Actual</status>'));
  assert.ok(alertXml.includes('rsa-sha256'));

  const updateXml = buildCapXml({ ...baseAlert, status: 'UPDATED' }, { signingKey: pem });
  assert.equal(validateCapXml(updateXml).valid, true);
  assert.ok(updateXml.includes('<msgType>Update</msgType>'));
  assert.ok(updateXml.includes('<references>'));

  const cancelXml = buildCapXml({ ...baseAlert, status: 'RESOLVED' }, { signingKey: pem });
  assert.equal(validateCapXml(cancelXml).valid, true);
  assert.ok(cancelXml.includes('<msgType>Cancel</msgType>'));

  const drillXml = buildCapXml({ ...baseAlert, isDrill: true }, { signingKey: pem });
  assert.equal(validateCapXml(drillXml).valid, true);
  assert.ok(drillXml.includes('<status>Exercise</status>'));

  const gsm7 = buildCellBroadcastText(baseAlert, { encoding: 'GSM-7', multiPage: false });
  const ucs2 = buildCellBroadcastText(baseAlert, { encoding: 'UCS-2', multiPage: false });
  assert.ok(gsm7.length <= 93);
  assert.ok(ucs2.length <= 70);
});
