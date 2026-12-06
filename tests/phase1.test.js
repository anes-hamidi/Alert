const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PushAdapter } = require('../lib/delivery/pushAdapter');
const { SmsAdapter } = require('../lib/delivery/smsAdapter');
const { CbcAdapter } = require('../lib/delivery/cbcAdapter');
const { DeliveryCoordinator } = require('../lib/delivery/coordinator');
const { quantizeCoarseLocation, buildTopicsForAlert, selectTargetDevicesFallback } = require('../lib/targeting');
const { CircuitBreaker, getOrComputeUrbanCached } = require('../lib/resilientGeo');
const { runCorridorWorker } = require('../workers/turfWorker');
const { InMemoryRedis } = require('../db/redis');
const { JsonRepository } = require('../db/repository');
const { hashPassword, hashWorkstationSecret } = require('../lib/auth');
const { generateTotpSecret, generateTotpCode, encryptTotpSecret } = require('../lib/totp');
const { createApp } = require('../src/app');

test('Privacy-preserving targeting quantizes location, builds wilaya/geohash topics, and honors TTL fallback', () => {
  const coarse = quantizeCoarseLocation(36.75381, 3.05889);
  assert.equal(coarse.wilayaCode, '16');
  assert.equal(coarse.geohash5.length, 5);
  assert.ok(Math.abs(coarse.lat - 36.76) < 0.021);

  const topics = buildTopicsForAlert({ lat: 36.7538, lon: 3.0588, radiusKm: 5, wilayaCode: '16' });
  assert.ok(topics.includes('wilaya:16'));
  assert.ok(topics.some((t) => t.startsWith('gh:')));

  const now = Date.now();
  const staleTs = new Date(now - 72 * 3600 * 1000).toISOString();
  const freshTs = new Date(now - 10 * 60 * 1000).toISOString();

  const matched = selectTargetDevicesFallback(
    [
      { id: 'd-fresh-in', lat: 36.76, lon: 3.05, lastLocationAt: freshTs, homeWilaya: '31', armed: true },
      { id: 'd-stale-wilaya', lat: 35.69, lon: -0.63, lastLocationAt: staleTs, homeWilaya: '16', armed: true },
      { id: 'd-stale-other', lat: 35.69, lon: -0.63, lastLocationAt: staleTs, homeWilaya: '31', armed: true }
    ],
    { lat: 36.7538, lon: 3.0588, radiusKm: 5, wilayaCode: '16' },
    { locationTtlHours: 24, nowMs: now }
  );

  assert.ok(matched.some((d) => d.id === 'd-fresh-in' && d.matchReason === 'fresh_location'));
  assert.ok(matched.some((d) => d.id === 'd-stale-wilaya' && d.matchReason === 'home_wilaya_fallback'));
  assert.equal(matched.some((d) => d.id === 'd-stale-other'), false);
});

test('Delivery adapters enforce iOS Critical Alerts flag, drill isolation, receipts, and SMS escalation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-deliv-'));
  const repo = new JsonRepository({ storePath: path.join(tmpDir, 'store.json'), seedDemoDevices: false });
  const pushStd = new PushAdapter({ enableIosCriticalAlerts: false });
  const pushCrit = new PushAdapter({ enableIosCriticalAlerts: true });
  const sms = new SmsAdapter();
  const cbc = new CbcAdapter();

  const prodAlert = {
    id: 'ALERT-PROD-1',
    childName: 'أمين',
    age: 6,
    clothing: 'سترة حمراء',
    areaName: 'الجزائر',
    contactPhone: '104',
    urgency: 'CRITICAL',
    isDrill: false,
    lat: 36.7538,
    lon: 3.0588,
    radiusKm: 5,
    wilayaCode: '16'
  };

  assert.equal(pushStd.buildPayload({ alert: prodAlert }).apns.payload.aps['interruption-level'], 'time-sensitive');
  assert.equal(pushCrit.buildPayload({ alert: prodAlert }).apns.payload.aps['interruption-level'], 'critical');

  const coordinator = new DeliveryCoordinator({ repo, pushAdapter: pushCrit, smsAdapter: sms, cbcAdapter: cbc });
  const devices = [
    { id: 'd1', contact: '0550111111', lat: 36.754, lon: 3.059, lastLocationAt: new Date().toISOString(), armed: true },
    { id: 'd2', contact: '0550222222', lat: 36.755, lon: 3.06, lastLocationAt: new Date().toISOString(), armed: true }
  ];

  // Drill MUST ONLY touch sse, never push/sms/cbc
  const drillAlert = { ...prodAlert, id: 'ALERT-DRILL-1', isDrill: true };
  const drillRes = await coordinator.dispatchAlert({ alert: drillAlert, devices });
  assert.equal(drillRes.sseSent, 2);
  assert.equal(drillRes.pushSent, 0);
  assert.equal(drillRes.cbcSent, false);
  assert.equal(pushCrit.sentLog.length, 0);
  assert.equal(cbc.sentLog.length, 0);

  // Production dispatch + ack d1 -> escalate only unacked d2 to SMS
  const prodRes = await coordinator.dispatchAlert({ alert: prodAlert, devices });
  assert.equal(prodRes.pushSent, 2);
  assert.equal(prodRes.cbcSent, true);

  await coordinator.recordAck({ alert: prodAlert, deviceId: 'd1', channel: 'push', status: 'seen' });
  const esc = await coordinator.escalateUnacknowledged(prodAlert, devices);
  assert.equal(esc.escalated, 1);
  assert.equal(sms.sentLog[0].to, '0550222222');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('CircuitBreaker trips on failures and Redis cache caches urban enrichment', async () => {
  const breaker = new CircuitBreaker({ name: 'test-osrm', failureThreshold: 2, resetTimeoutMs: 5000 });
  await assert.rejects(() => breaker.exec(async () => { throw new Error('down'); }));
  await assert.rejects(() => breaker.exec(async () => { throw new Error('down'); }));
  assert.equal(breaker.state, 'OPEN');
  await assert.rejects(() => breaker.exec(async () => 'ok'), (err) => err.code === 'CIRCUIT_OPEN');

  const redis = new InMemoryRedis('test');
  let calls = 0;
  const r1 = await getOrComputeUrbanCached(redis, { lat: 36.75381, lon: 3.05881, radiusKm: 5 }, async () => {
    calls += 1;
    return { partitionSource: 'osm_roads' };
  });
  const r2 = await getOrComputeUrbanCached(redis, { lat: 36.75382, lon: 3.05882, radiusKm: 5 }, async () => {
    calls += 1;
    return { partitionSource: 'osm_roads' };
  });
  assert.equal(r1.cached, false);
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);
  await redis.close();
});

test('worker_threads turfWorker computes buffered corridor union off main thread', async () => {
  const res = await runCorridorWorker([
    {
      points: [
        { lat: 36.75, lon: 3.04 },
        { lat: 36.76, lon: 3.07 }
      ]
    },
    {
      points: [
        { lat: 36.752, lon: 3.05 },
        { lat: 36.762, lon: 3.06 }
      ]
    }
  ]);
  assert.ok(res.corridorGeoJSON);
  assert.ok(res.corridorAreaKm2 > 0.2);
});

test('Phase 1 HTTP integration: async POST /api/alerts, ack receipts, topics, and SSE Last-Event-ID replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-p1-'));
  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    redisUrl: '',
    enforceAuth: true,
    requireTwoPersonApproval: false,
    requirePreapprovedWorkstation: true,
    logLevel: 'silent'
  });
  const { app, config, repo, redis } = appCtx;

  const wsSecret = 'ws-p1-secret-token';
  await repo.upsertWorkstation({
    id: 'WS-P1',
    code: '16-P1',
    name: 'P1 WS',
    wilayaCode: '16',
    ipAllowlist: ['127.0.0.1', '::1'],
    secretHash: hashWorkstationSecret(wsSecret, config.workstationSigningSecret),
    isPreapproved: true,
    isActive: true
  });
  const totpSec = generateTotpSecret();
  await repo.createUser({
    email: 'op-p1@nidaa.dz',
    fullName: 'Op P1',
    passwordHash: hashPassword('StrongP1Pass!'),
    role: 'admin',
    workstationId: 'WS-P1',
    totpSecretEnc: encryptTotpSecret(totpSec, config.totpEncryptionKey),
    totpEnabled: true,
    mfaRequired: true
  });

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'op-p1@nidaa.dz',
        password: 'StrongP1Pass!',
        workstationId: 'WS-P1',
        totpCode: generateTotpCode(totpSec)
      })
    });
    const session = await loginRes.json();
    const hdrs = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.accessToken}`,
      'x-workstation-id': 'WS-P1',
      'x-workstation-secret': wsSecret
    };

    // 1. Privacy topics endpoint
    const topicsRes = await (await fetch(`${base}/api/targeting/topics?lat=36.7538&lon=3.0588`)).json();
    assert.ok(topicsRes.subscribeTopics.includes('wilaya:16'));

    // 2. Non-blocking alert creation (returns immediately with enrichmentQueued: true)
    const createRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        childName: 'ياسين',
        age: 5,
        areaName: 'الأبيار',
        contactPhone: '104',
        isDrill: true,
        lat: 36.76,
        lon: 3.03,
        radiusKm: 3
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.enrichmentQueued, true);

    // Record baseline stream ID BEFORE activation broadcast
    const idBefore = await redis.appendStreamEvent('sse_events', JSON.stringify({ eventName: 'marker', data: {} }));

    // 3. Approve drill -> emits SSE alert_triggered + records receipt
    const apprRes = await fetch(`${base}/api/alerts/${created.alert.id}/approve`, {
      method: 'POST',
      headers: hdrs
    });
    assert.equal(apprRes.status, 200);

    // 4. Device acknowledgement -> updates receipt to seen
    const ackRes = await fetch(`${base}/api/alerts/${created.alert.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-101', channel: 'sse', status: 'seen' })
    });
    assert.equal(ackRes.status, 200);
    const receiptsRes = await (await fetch(`${base}/api/alerts/${created.alert.id}/receipts`, { headers: hdrs })).json();
    assert.ok(receiptsRes.receipts.some((r) => r.deviceId === 'dev-101' && r.status === 'seen'));

    // 5. SSE Last-Event-ID replay returns missed alert_triggered event
    const ctrl = new AbortController();
    const sseRes = await fetch(`${base}/api/stream`, {
      headers: { 'Last-Event-ID': idBefore },
      signal: ctrl.signal
    });
    assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = Buffer.from(value).toString('utf8');
    ctrl.abort();
    assert.ok(chunk.includes('event: alert_triggered'));
  } finally {
    await new Promise((r) => server.close(r));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
