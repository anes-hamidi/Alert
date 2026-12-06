const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  EICAR_TEST_SIG,
  stripJpegMetadata,
  processSecureImageUpload,
  ObjectStorageAdapter
} = require('../lib/uploads');
const { runRetentionSweep } = require('../lib/retention');
const { JsonRepository } = require('../db/repository');
const { createApp } = require('../src/app');
const { hashPassword, signAccessToken } = require('../lib/auth');
const { runFullE2EDemo } = require('../scripts/demo-e2e');

test('Phase 3: hardened upload pipeline validates magic bytes, strips EXIF, blocks malware/EICAR, stores outside public/', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-up-'));
  const storage = new ObjectStorageAdapter({ sandboxDir: tmpDir });

  // Build synthetic JPEG with APP1 EXIF segment ("ExifGPS:SECRET") + SOS image data
  const exifData = Buffer.from('Exif\0\0GPS:SECRET_EXIF_DATA', 'ascii');
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(2 + exifData.length);
  const jpegWithExif = Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([0xff, 0xe1]), // APP1 EXIF marker
    app1Len,
    exifData,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x02, 0x03, 0xff, 0xd9]) // SOS + EOI
  ]);

  const cleanStrip = stripJpegMetadata(jpegWithExif);
  assert.equal(cleanStrip.includes('SECRET_EXIF_DATA'), false);

  const uploaded = await processSecureImageUpload({ buffer: jpegWithExif, storage });
  assert.equal(uploaded.mimeType, 'image/jpeg');
  assert.equal(uploaded.exifStripped, true);
  assert.ok(fs.existsSync(path.join(tmpDir, uploaded.key)));

  // Reject disguised HTML/executable
  await assert.rejects(
    () => processSecureImageUpload({ buffer: Buffer.from('<html><script>evil()</script></html>'), storage }),
    (err) => err.code === 'MALWARE_DETECTED'
  );
  await assert.rejects(
    () => processSecureImageUpload({ buffer: Buffer.from(EICAR_TEST_SIG), storage }),
    (err) => err.code === 'MALWARE_DETECTED'
  );
  await assert.rejects(
    () => processSecureImageUpload({ buffer: Buffer.from('MZ\x90\x00not_an_image_payload'), storage }),
    (err) => err.code === 'INVALID_FILE_TYPE'
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 3: Law 18-07 retention sweep anonymizes resolved alert PII & purges stale device locations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-ret-'));
  const storePath = path.join(tmpDir, 'store.json');
  const repo = new JsonRepository({ storePath, seedDemoDevices: false });

  const oldIso = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
  const store = repo._read();
  store.alerts.push({
    id: 'ALERT-OLD',
    status: 'RESOLVED',
    resolutionType: 'FOUND_SAFE',
    childName: 'طفل قديم',
    description: 'وصف',
    clothing: 'معطف',
    contactPhone: '0550001122',
    photoDataUrl: 'data:image/jpeg;base64,ABC',
    lat: 36.75,
    lon: 3.05,
    radiusKm: 3,
    sightings: [{ id: 'S-1', reporterPhone: '0550', reporterDeviceId: 'dev-x', notes: 'test', lat: 36.75, lon: 3.05 }],
    resolvedAt: oldIso,
    createdAt: oldIso
  });
  store.devices.push({ id: 'dev-stale', label: 'old', lat: 36.75, lon: 3.05, lastLocationAt: oldIso, armed: true });
  repo._write(store);

  const summary = await runRetentionSweep(repo, { resolvedAlertTtlDays: 30, deviceLocationTtlHours: 24 });
  assert.equal(summary.anonymizedAlerts, 1);
  assert.equal(summary.purgedDeviceLocations, 1);

  const after = repo._read();
  assert.equal(after.alerts[0].childName, '[ANONYMIZED]');
  assert.equal(after.alerts[0].photoDataUrl, '');
  assert.equal(after.devices[0].lat, null);
  assert.ok(after.auditLog.some((e) => e.action === 'LAW_18_07_RETENTION_SWEEP'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 3: Prometheus /metrics, /api/ready, and Chaos resilience (Redis outage -> 503 readiness, API survives)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-chaos-'));
  let redisHealthy = true;
  const fakeRedis = {
    mode: 'chaos-mock',
    async ping() {
      if (!redisHealthy) throw new Error('Redis connection lost');
      return 'PONG';
    },
    async incrementRateWindow() { return { count: 1, ttlSec: 60 }; },
    async subscribe() {},
    async publish() {},
    async appendStreamEvent() { return '1-1'; },
    async readStreamSince() { return []; },
    async close() {}
  };

  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    redis: fakeRedis,
    logLevel: 'silent'
  });

  const server = appCtx.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const readyOk = await fetch(`${base}/api/ready`);
    assert.equal(readyOk.status, 200);

    // Chaos: inject Redis failure -> readiness drops to 503 while /metrics and /api/algeria/wilayas stay up
    redisHealthy = false;
    const readyFail = await fetch(`${base}/api/ready`);
    assert.equal(readyFail.status, 503);

    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsBody = await metricsRes.text();
    assert.ok(metricsBody.includes('nidaa_sse_connected_clients'));
    assert.ok(metricsBody.includes('nidaa_time_to_first_notification_seconds'));
  } finally {
    await new Promise((r) => server.close(r));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Definition of Done E2E: full production & drill alert lifecycle verification', async () => {
  const prod = await runFullE2EDemo({ isDrill: false });
  assert.equal(prod.ok, true);
  assert.ok(prod.auditCount >= 6);

  const drill = await runFullE2EDemo({ isDrill: true });
  assert.equal(drill.ok, true);
  assert.equal(drill.isDrill, true);
});

test('Security hardening: server strips HTML/XSS tags on text inputs and rejects XSS-only sightings', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-xss-'));
  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    enforceAuth: false,
    seedDemoDevices: false,
    logLevel: 'silent'
  });

  const server = appCtx.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Register volunteer with HTML/XSS injection in name & areaLabel
    const volRes = await fetch(`${base}/api/volunteers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '<b>أحمد</b><script>alert(1)</script>',
        contact: '0550123456',
        areaLabel: '<img src=x onerror=alert(1)>حي النصر',
        lat: 36.7538,
        lon: 3.0588,
        consentAccepted: true
      })
    });
    assert.equal(volRes.status, 201);
    const volData = await volRes.json();
    assert.equal(volData.volunteer.name.includes('<'), false);
    assert.equal(volData.volunteer.name.includes('>'), false);
    assert.equal(volData.volunteer.areaLabel, 'حي النصر');

    // 2. Create drill alert with SVG XSS attempt in childName
    const alertRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        childName: '<svg onload=alert(1)>يوسف',
        age: 6,
        contactPhone: '104',
        lat: 36.7538,
        lon: 3.0588,
        radiusKm: 3,
        isDrill: true
      })
    });
    assert.equal(alertRes.status, 201);
    const { alert } = await alertRes.json();
    assert.equal(alert.childName, 'يوسف');

    // Submit & activate drill alert so sightings can be posted
    await fetch(`${base}/api/alerts/${alert.id}/submit`, { method: 'POST' });
    await fetch(`${base}/api/alerts/${alert.id}/approve`, { method: 'POST' });

    // 3. XSS-only sighting notes collapses to empty string -> rejected with 400
    const badSightRes = await fetch(`${base}/api/alerts/${alert.id}/sightings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notes: '<img src=x onerror=alert(1)>',
        lat: 36.754,
        lon: 3.059
      })
    });
    assert.equal(badSightRes.status, 400);

    // 4. Mixed text + HTML tag sighting -> strips tags cleanly
    const okSightRes = await fetch(`${base}/api/alerts/${alert.id}/sightings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notes: 'شوهد قرب <b>المسجد</b>',
        lat: 36.754,
        lon: 3.059
      })
    });
    assert.equal(okSightRes.status, 201);
    const okSight = await okSightRes.json();
    assert.equal(okSight.sighting.notes, 'شوهد قرب المسجد');
  } finally {
    await new Promise((r) => server.close(r));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PII boundary: /api/volunteers & /api/devices redact contact & quantize coords unless authenticated commander', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-pii-'));
  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    enforceAuth: true,
    seedDemoDevices: false,
    logLevel: 'silent'
  });

  const opUser = await appCtx.repo.createUser({
    email: 'cmd-pii@nidaa.dz',
    fullName: 'Commander PII',
    passwordHash: hashPassword('StrongCmdPass!23'),
    role: 'authority_operator',
    mfaRequired: true
  });
  const opToken = signAccessToken(opUser, appCtx.config, { mfaVerified: true });

  const server = appCtx.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const volRes = await fetch(`${base}/api/volunteers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'كريم متطوع',
        contact: '0550778899',
        areaLabel: 'باب الزوار',
        lat: 36.71789,
        lon: 3.18289,
        consentAccepted: true
      })
    });
    assert.equal(volRes.status, 201);

    // Public / unauthenticated GET /api/volunteers & /api/devices must redact contact and quantize coordinates
    const pubVols = await (await fetch(`${base}/api/volunteers`)).json();
    assert.equal(pubVols.volunteers.length, 1);
    assert.equal(pubVols.volunteers[0].contact, undefined);
    assert.equal(pubVols.volunteers[0].locationCoarse, true);
    assert.notEqual(pubVols.volunteers[0].lat, 36.71789);

    const pubDevs = await (await fetch(`${base}/api/devices`)).json();
    assert.equal(pubDevs.devices.length, 1);
    assert.equal(pubDevs.devices[0].contact, undefined);
    assert.equal(pubDevs.devices[0].locationCoarse, true);

    // Authenticated commander gets exact contact & coords + audit trail
    const cmdVols = await (
      await fetch(`${base}/api/volunteers`, { headers: { Authorization: `Bearer ${opToken}` } })
    ).json();
    assert.equal(cmdVols.volunteers[0].contact, '0550778899');
    assert.equal(cmdVols.volunteers[0].lat, 36.71789);
    assert.equal(cmdVols.volunteers[0].locationCoarse, undefined);

    const cmdDevs = await (
      await fetch(`${base}/api/devices`, { headers: { Authorization: `Bearer ${opToken}` } })
    ).json();
    assert.equal(cmdDevs.devices[0].contact, '0550778899');
    assert.equal(cmdDevs.devices[0].lat, 36.71789);

    const logs = await appCtx.repo.listAuditLogs({ limit: 50 });
    assert.ok(logs.some((e) => e.action === 'SENSITIVE_DATA_READ' && e.entityType === 'volunteers'));
    assert.ok(logs.some((e) => e.action === 'SENSITIVE_DATA_READ' && e.entityType === 'devices'));
  } finally {
    await new Promise((r) => server.close(r));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
