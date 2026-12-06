const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ALGERIA_WILAYAS, isInsideAlgeria } = require('../lib/algeriaGeo');
const { computeRadiusPolicy, validateRequestedRadiusKm } = require('../lib/radiusPolicy');
const {
  generateTotpSecret,
  generateTotpCode,
  verifyTotpCode,
  encryptTotpSecret,
  decryptTotpSecret
} = require('../lib/totp');
const {
  hashPassword,
  verifyPassword,
  hashWorkstationSecret
} = require('../lib/auth');
const {
  evaluateTransition,
  assertChannelAllowedForAlert,
  StateTransitionError
} = require('../lib/alertStateMachine');
const { JsonRepository } = require('../db/repository');
const { createApp } = require('../src/app');

test('isInsideAlgeria uses real Algeria polygon: accepts all 58 wilayas and rejects neighbors inside old bbox', () => {
  for (const w of ALGERIA_WILAYAS) {
    assert.equal(isInsideAlgeria(w.lat, w.lon), true, `Expected Wilaya ${w.code} ${w.name} to be inside Algeria`);
  }
  assert.equal(isInsideAlgeria(27.6711, -8.1474), true); // Tindouf
  assert.equal(isInsideAlgeria(24.5542, 9.484), true); // Djanet

  // Neighboring country points & sea inside the legacy bounding box MUST fail
  assert.equal(isInsideAlgeria(34.6814, -1.9086), false); // Oujda, Morocco
  assert.equal(isInsideAlgeria(32.1089, -1.2286), false); // Figuig, Morocco
  assert.equal(isInsideAlgeria(36.9544, 8.758), false); // Tabarka, Tunisia
  assert.equal(isInsideAlgeria(33.9197, 8.1335), false); // Tozeur, Tunisia
  assert.equal(isInsideAlgeria(30.1337, 9.5007), false); // Ghadames, Libya
  assert.equal(isInsideAlgeria(19.0, 5.0), false); // Niger border outside Algeria
  assert.equal(isInsideAlgeria(19.5, 0.5), false); // Mali Kidal region
  assert.equal(isInsideAlgeria(36.85, 3.05), false); // Mediterranean Sea north of Algiers
});

test('radiusPolicy computes age/time/mode radius and enforces server hard cap', () => {
  const toddlerFoot = computeRadiusPolicy({ age: 4, minutesElapsed: 30, transportMode: 'foot' });
  const teenVehicle = computeRadiusPolicy({ age: 15, minutesElapsed: 90, transportMode: 'vehicle' });
  assert.ok(toddlerFoot.recommendedRadiusKm < teenVehicle.recommendedRadiusKm);
  assert.ok(teenVehicle.recommendedRadiusKm <= 50);

  assert.equal(validateRequestedRadiusKm(10, { minKm: 0.5, hardCapKm: 50 }).valid, true);
  assert.equal(validateRequestedRadiusKm(0.1, { minKm: 0.5, hardCapKm: 50 }).valid, false);
  assert.equal(validateRequestedRadiusKm(55, { minKm: 0.5, hardCapKm: 50 }).valid, false);
});

test('totp generates, encrypts, decrypts, and validates 6-digit MFA tokens', () => {
  const secret = generateTotpSecret();
  const encKey = 'test-encryption-key-32-bytes-len';
  const enc = encryptTotpSecret(secret, encKey);
  assert.equal(decryptTotpSecret(enc, encKey), secret);

  const now = Date.now();
  const code = generateTotpCode(secret, now);
  assert.match(code, /^\d{6}$/);
  assert.equal(verifyTotpCode(secret, code, { timestampMs: now }), true);
  assert.equal(verifyTotpCode(secret, '000000', { timestampMs: now }), false);
});

test('alertStateMachine enforces two-person approval and strict drill channel isolation', () => {
  const nonDrill = { id: 'ALERT-1', status: 'DRAFT', isDrill: false };
  assert.throws(
    () => evaluateTransition(nonDrill, 'APPROVE_ACTIVATE', { id: 'approver-1', role: 'authority_approver' }),
    (err) => err instanceof StateTransitionError && err.code === 'APPROVAL_STEP1_REQUIRED'
  );

  const step1 = evaluateTransition(nonDrill, 'SUBMIT_FOR_APPROVAL', { id: 'op-1', role: 'authority_operator' }, { workstationId: 'WS-1' });
  assert.equal(step1.toState, 'PENDING_APPROVAL');
  Object.assign(nonDrill, step1.updates);

  // Same user cannot be second approver
  assert.throws(
    () => evaluateTransition(nonDrill, 'APPROVE_ACTIVATE', { id: 'op-1', role: 'admin' }, { workstationId: 'WS-1' }),
    (err) => err instanceof StateTransitionError && err.code === 'TWO_PERSON_APPROVAL_VIOLATION'
  );

  // Distinct second approver succeeds
  const step2 = evaluateTransition(nonDrill, 'APPROVE_ACTIVATE', { id: 'appr-2', role: 'authority_approver' }, { workstationId: 'WS-2' });
  assert.equal(step2.toState, 'ACTIVE');
  assert.equal(step2.updates.approvedBy2, 'appr-2');

  // Drill isolation
  const drillAlert = { id: 'ALERT-DRILL', status: 'ACTIVE', isDrill: true };
  assert.equal(assertChannelAllowedForAlert(drillAlert, 'sse'), true);
  for (const ch of ['push', 'sms', 'cbc']) {
    assert.throws(
      () => assertChannelAllowedForAlert(drillAlert, ch),
      (err) => err.code === 'DRILL_ISOLATION_VIOLATION'
    );
  }
});

test('Phase 0 HTTP integration: MFA login, preapproved workstations, two-person approval, volunteer approval, audit trail, rate limit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-p0-'));
  const storePath = path.join(tmpDir, 'store.json');

  const appCtx = await createApp({
    storageDriver: 'json',
    storePath,
    redisUrl: '',
    enforceAuth: true,
    requireTwoPersonApproval: true,
    requirePreapprovedWorkstation: true,
    corsOrigins: ['http://localhost:3000'],
    rateLimitIpMax: 100,
    rateLimitDeviceMax: 3,
    logLevel: 'silent'
  });

  const { app, config, repo } = appCtx;

  // Provision 2 preapproved workstations + 1 unapproved workstation + operator + approver
  const ws1Secret = 'ws1-super-secret-token';
  const ws2Secret = 'ws2-super-secret-token';
  await repo.upsertWorkstation({
    id: 'WS-ALGIERS-HQ',
    code: '16-HQ',
    name: 'مركز الجزائر',
    wilayaCode: '16',
    ipAllowlist: ['127.0.0.1', '::1'],
    secretHash: hashWorkstationSecret(ws1Secret, config.workstationSigningSecret),
    isPreapproved: true,
    isActive: true
  });
  await repo.upsertWorkstation({
    id: 'WS-ORAN-OPS',
    code: '31-OPS',
    name: 'مركز وهران',
    wilayaCode: '31',
    ipAllowlist: ['127.0.0.1', '::1'],
    secretHash: hashWorkstationSecret(ws2Secret, config.workstationSigningSecret),
    isPreapproved: true,
    isActive: true
  });
  await repo.upsertWorkstation({
    id: 'WS-ROGUE',
    code: '99-UNAPPROVED',
    name: 'محطة غير معتمدة',
    wilayaCode: '16',
    secretHash: hashWorkstationSecret('rogue-secret-key', config.workstationSigningSecret),
    isPreapproved: false,
    isActive: true
  });

  const opSecret = generateTotpSecret();
  await repo.createUser({
    email: 'op1@nidaa.dz',
    fullName: 'Operator One',
    passwordHash: hashPassword('StrongOpPass!23'),
    role: 'authority_operator',
    workstationId: 'WS-ALGIERS-HQ',
    totpSecretEnc: encryptTotpSecret(opSecret, config.totpEncryptionKey),
    totpEnabled: true,
    mfaRequired: true
  });

  const apprSecret = generateTotpSecret();
  await repo.createUser({
    email: 'appr2@nidaa.dz',
    fullName: 'Approver Two',
    passwordHash: hashPassword('StrongApprPass!23'),
    role: 'authority_approver',
    workstationId: 'WS-ORAN-OPS',
    totpSecretEnc: encryptTotpSecret(apprSecret, config.totpEncryptionKey),
    totpEnabled: true,
    mfaRequired: true
  });

  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated POST /api/alerts -> 401
    const unauth = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ childName: 'Test', age: 6, lat: 36.75, lon: 3.05, radiusKm: 3, contactPhone: '104' })
    });
    assert.equal(unauth.status, 401);

    // 2. Disallowed CORS origin -> 403
    const badCors = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.equal(badCors.status, 403);

    // 3. Operator login requires TOTP, rejects unapproved workstation
    const missingMfa = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'op1@nidaa.dz', password: 'StrongOpPass!23', workstationId: 'WS-ALGIERS-HQ' })
    });
    assert.equal(missingMfa.status, 401);

    const unapprovedWsLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'op1@nidaa.dz',
        password: 'StrongOpPass!23',
        workstationId: 'WS-ROGUE',
        totpCode: generateTotpCode(opSecret)
      })
    });
    assert.equal(unapprovedWsLogin.status, 403);

    // Valid operator MFA login
    const opLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'op1@nidaa.dz',
        password: 'StrongOpPass!23',
        workstationId: 'WS-ALGIERS-HQ',
        totpCode: generateTotpCode(opSecret)
      })
    });
    assert.equal(opLoginRes.status, 200);
    const opSession = await opLoginRes.json();
    assert.equal(opSession.mfaVerified, true);

    // Refresh token rotation
    const refreshRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: opSession.refreshToken })
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    // Reusing consumed refresh token fails
    const replayRefresh = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: opSession.refreshToken })
    });
    assert.equal(replayRefresh.status, 401);

    const opHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${refreshed.accessToken}`,
      'x-workstation-id': 'WS-ALGIERS-HQ',
      'x-workstation-secret': ws1Secret
    };

    // 4. Reject neighbor country coordinate (Oujda Morocco) & radius > hard cap
    const oujdaRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        childName: 'طفل اختبار',
        age: 7,
        lat: 34.6814,
        lon: -1.9086,
        radiusKm: 4,
        contactPhone: '104'
      })
    });
    assert.equal(oujdaRes.status, 400);

    const bigRadiusRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        childName: 'طفل اختبار',
        age: 7,
        lat: 36.7538,
        lon: 3.0588,
        radiusKm: 90,
        contactPhone: '104'
      })
    });
    assert.equal(bigRadiusRes.status, 400);

    // 5. Create DRAFT alert
    const draftRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        childName: 'سيف الدين',
        age: 6,
        gender: 'male',
        clothing: 'معطف أزرق',
        areaName: 'ساحة أول ماي - الجزائر',
        contactPhone: '104',
        urgency: 'CRITICAL',
        isDrill: false,
        lat: 36.7538,
        lon: 3.0588,
        radiusKm: 3
      })
    });
    assert.equal(draftRes.status, 201);
    const { alert: draftAlert } = await draftRes.json();
    assert.equal(draftAlert.status, 'DRAFT');

    // Public list hides DRAFT alerts!
    const pubListBefore = await (await fetch(`${base}/api/alerts`)).json();
    assert.equal(pubListBefore.alerts.some((a) => a.id === draftAlert.id), false);

    // 6. Submit DRAFT -> PENDING_APPROVAL
    const submitRes = await fetch(`${base}/api/alerts/${draftAlert.id}/submit`, {
      method: 'POST',
      headers: opHeaders
    });
    assert.equal(submitRes.status, 200);
    assert.equal((await submitRes.json()).alert.status, 'PENDING_APPROVAL');

    // Approver logs in on second preapproved workstation (WS-ORAN-OPS)
    const apprLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'appr2@nidaa.dz',
        password: 'StrongApprPass!23',
        workstationId: 'WS-ORAN-OPS',
        totpCode: generateTotpCode(apprSecret)
      })
    });
    const apprSession = await apprLoginRes.json();
    const apprHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apprSession.accessToken}`,
      'x-workstation-id': 'WS-ORAN-OPS',
      'x-workstation-secret': ws2Secret
    };

    // Approve & activate: PENDING_APPROVAL -> ACTIVE
    const activateRes = await fetch(`${base}/api/alerts/${draftAlert.id}/approve`, {
      method: 'POST',
      headers: apprHeaders
    });
    assert.equal(activateRes.status, 200);
    const activated = (await activateRes.json()).alert;
    assert.equal(activated.status, 'ACTIVE');
    assert.ok(activated.approvedBy1 && activated.approvedBy2 && activated.approvedBy1 !== activated.approvedBy2);

    // Now visible publicly
    const pubListAfter = await (await fetch(`${base}/api/alerts`)).json();
    assert.equal(pubListAfter.alerts.some((a) => a.id === draftAlert.id), true);

    // Audit log recorded all transitions
    const auditRes = await fetch(`${base}/api/alerts/${draftAlert.id}/audit`, { headers: apprHeaders });
    assert.equal(auditRes.status, 200);
    const { audit } = await auditRes.json();
    const actions = audit.map((e) => e.action);
    assert.ok(actions.includes('ALERT_DRAFT_CREATED'));
    assert.ok(actions.includes('SUBMIT_FOR_APPROVAL'));
    assert.ok(actions.includes('APPROVE_ACTIVATE'));

    // 7. Volunteer registration -> Operator requests volunteer -> Volunteer approves participation
    const volRegRes = await fetch(`${base}/api/volunteers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'فريد المتطوع',
        contact: '0550112233',
        role: 'search_volunteer',
        areaLabel: 'باب الوادي',
        lat: 36.79,
        lon: 3.05,
        gpsSource: 'live_gps',
        consentAccepted: true
      })
    });
    assert.equal(volRegRes.status, 201);
    const { volunteer, volunteerToken } = await volRegRes.json();

    const reqPartRes = await fetch(`${base}/api/alerts/${draftAlert.id}/volunteer-requests`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ volunteerId: volunteer.id, sectorCode: 'Z-01', message: 'يرجى تأكيد مشاركتك' })
    });
    assert.equal(reqPartRes.status, 201);
    const { request: partReq } = await reqPartRes.json();
    assert.equal(partReq.status, 'pending');

    const respPartRes = await fetch(`${base}/api/volunteer-requests/${partReq.id}/respond`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${volunteerToken}`
      },
      body: JSON.stringify({ status: 'approved', responseNote: 'أنا في الميدان الآن' })
    });
    assert.equal(respPartRes.status, 200);
    assert.equal((await respPartRes.json()).request.status, 'approved');

    // 8. Drill receipt isolation check in repo
    await assert.rejects(
      () =>
        repo.recordDeliveryReceipt({
          alertId: draftAlert.id,
          deviceId: volunteer.deviceId,
          channel: 'cbc',
          status: 'sent',
          isDrill: true
        }),
      (err) => err.code === 'DRILL_ISOLATION_VIOLATION'
    );

    // 9. Resolve ACTIVE -> RESOLVED (FOUND_SAFE) and check per-device rate limiter (max 3/min)
    const resolveRes = await fetch(`${base}/api/alerts/${draftAlert.id}/resolve`, {
      method: 'POST',
      headers: apprHeaders,
      body: JSON.stringify({ resolutionType: 'FOUND_SAFE' })
    });
    assert.equal(resolveRes.status, 200);
    assert.equal((await resolveRes.json()).alert.status, 'RESOLVED');

    for (let i = 0; i < 3; i++) {
      const okLoc = await fetch(`${base}/api/devices/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev-rl-check', lat: 36.75, lon: 3.05 })
      });
      assert.equal(okLoc.status, 200);
    }
    const throttledLoc = await fetch(`${base}/api/devices/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-rl-check', lat: 36.75, lon: 3.05 })
    });
    assert.equal(throttledLoc.status, 429);

    // 10. Append-only audit log check in JsonRepository
    const jsonRepo = new JsonRepository({ storePath });
    const raw = jsonRepo._read();
    raw.auditLog.pop();
    assert.throws(() => jsonRepo._write(raw), /append-only/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
