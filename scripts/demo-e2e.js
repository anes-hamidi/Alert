/**
 * Full Definition-of-Done End-to-End Demo & Drill Runner:
 * create DRAFT -> submit (Approval 1, WS-1) -> 2-person approve (Approval 2, WS-2) ->
 * instant broadcast -> async enrichment -> volunteer request & approval ->
 * device acknowledgement -> sighting report -> track & incremental coverage update ->
 * operational update & Update CAP 1.2 -> resolve FOUND_SAFE & Cancel CAP 1.2 -> audit trail.
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApp } = require('../src/app');
const { hashPassword, hashWorkstationSecret } = require('../lib/auth');
const { generateTotpSecret, generateTotpCode, encryptTotpSecret } = require('../lib/totp');
const { validateCapXml } = require('../lib/cap');

async function runFullE2EDemo({ isDrill = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-e2e-'));
  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    redisUrl: '',
    enforceAuth: true,
    requireTwoPersonApproval: true,
    requirePreapprovedWorkstation: true,
    logLevel: 'silent'
  });
  const { app, config, repo } = appCtx;

  const ws1Secret = 'e2e-ws1-secret-value';
  const ws2Secret = 'e2e-ws2-secret-value';
  await repo.upsertWorkstation({
    id: 'WS-ALGIERS-HQ',
    code: '16-HQ',
    name: 'الجزائر المركز',
    wilayaCode: '16',
    ipAllowlist: ['127.0.0.1', '::1'],
    secretHash: hashWorkstationSecret(ws1Secret, config.workstationSigningSecret),
    isPreapproved: true,
    isActive: true
  });
  await repo.upsertWorkstation({
    id: 'WS-ORAN-OPS',
    code: '31-OPS',
    name: 'وهران الجهوية',
    wilayaCode: '31',
    ipAllowlist: ['127.0.0.1', '::1'],
    secretHash: hashWorkstationSecret(ws2Secret, config.workstationSigningSecret),
    isPreapproved: true,
    isActive: true
  });

  const opTotp = generateTotpSecret();
  await repo.createUser({
    email: 'e2e-op@nidaa.dz',
    fullName: 'مشغل العمليات',
    passwordHash: hashPassword('E2eOpPass!99'),
    role: 'authority_operator',
    workstationId: 'WS-ALGIERS-HQ',
    totpSecretEnc: encryptTotpSecret(opTotp, config.totpEncryptionKey),
    totpEnabled: true,
    mfaRequired: true
  });
  const apprTotp = generateTotpSecret();
  await repo.createUser({
    email: 'e2e-appr@nidaa.dz',
    fullName: 'المعتمد الثاني',
    passwordHash: hashPassword('E2eApprPass!99'),
    role: 'authority_approver',
    workstationId: 'WS-ORAN-OPS',
    totpSecretEnc: encryptTotpSecret(apprTotp, config.totpEncryptionKey),
    totpEnabled: true,
    mfaRequired: true
  });

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const opLogin = await (
      await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'e2e-op@nidaa.dz',
          password: 'E2eOpPass!99',
          workstationId: 'WS-ALGIERS-HQ',
          totpCode: generateTotpCode(opTotp)
        })
      })
    ).json();

    const apprLogin = await (
      await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'e2e-appr@nidaa.dz',
          password: 'E2eApprPass!99',
          workstationId: 'WS-ORAN-OPS',
          totpCode: generateTotpCode(apprTotp)
        })
      })
    ).json();

    const opHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opLogin.accessToken}`,
      'x-workstation-id': 'WS-ALGIERS-HQ',
      'x-workstation-secret': ws1Secret
    };
    const apprHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apprLogin.accessToken}`,
      'x-workstation-id': 'WS-ORAN-OPS',
      'x-workstation-secret': ws2Secret
    };

    // 1. Register volunteer
    const volRes = await (
      await fetch(`${base}/api/volunteers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'متطوع الميدان',
          contact: '0550998877',
          role: 'search_volunteer',
          areaLabel: 'ساحة أول ماي',
          lat: 36.754,
          lon: 3.059,
          gpsSource: 'live_gps',
          consentAccepted: true
        })
      })
    ).json();

    // 2. Create DRAFT alert
    const createRes = await (
      await fetch(`${base}/api/alerts`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({
          childName: 'آدم بن علي',
          age: 6,
          clothing: 'سترة حمراء',
          areaName: 'ساحة أول ماي - الجزائر',
          contactPhone: '104',
          urgency: 'CRITICAL',
          isDrill,
          lat: 36.7538,
          lon: 3.0588,
          radiusKm: 3
        })
      })
    ).json();
    const alertId = createRes.alert.id;
    assert.equal(createRes.alert.status, 'DRAFT');

    // 3. Submit DRAFT -> PENDING_APPROVAL
    const submitRes = await (await fetch(`${base}/api/alerts/${alertId}/submit`, { method: 'POST', headers: opHeaders })).json();
    assert.equal(submitRes.alert.status, 'PENDING_APPROVAL');

    // 4. Two-person approve PENDING_APPROVAL -> ACTIVE (instant broadcast + receipts)
    const approveRes = await (await fetch(`${base}/api/alerts/${alertId}/approve`, { method: 'POST', headers: apprHeaders })).json();
    assert.equal(approveRes.alert.status, 'ACTIVE');
    if (isDrill) {
      assert.equal(approveRes.delivery.pushSent, 0);
      assert.equal(approveRes.delivery.cbcSent, false);
    } else {
      assert.ok(approveRes.delivery.pushSent >= 1);
      assert.equal(approveRes.delivery.cbcSent, true);
    }

    // 5. Request volunteer & volunteer explicitly approves participation
    const vReq = await (
      await fetch(`${base}/api/alerts/${alertId}/volunteer-requests`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ volunteerId: volRes.volunteer.id, sectorCode: 'Z-01' })
      })
    ).json();
    const vResp = await (
      await fetch(`${base}/api/volunteer-requests/${vReq.request.id}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${volRes.volunteerToken}` },
        body: JSON.stringify({ status: 'approved' })
      })
    ).json();
    assert.equal(vResp.request.status, 'approved');

    // 6. Device acknowledgement
    const ackRes = await (
      await fetch(`${base}/api/alerts/${alertId}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: volRes.volunteer.deviceId, channel: 'sse', status: 'seen' })
      })
    ).json();
    assert.equal(ackRes.receipt.status, 'seen');

    // 7. Sighting report
    const sightRes = await (
      await fetch(`${base}/api/alerts/${alertId}/sightings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: 36.7542,
          lon: 3.0595,
          notes: 'شوهد قرب مدخل المحطة',
          deviceId: volRes.volunteer.deviceId
        })
      })
    ).json();
    assert.equal(sightRes.sighting.reporterTrustLevel, 'registered_volunteer');

    // 8. Patrol track & coverage update
    const trkRes = await (
      await fetch(`${base}/api/alerts/${alertId}/tracks`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({
          teamName: 'فرقة #1',
          mode: 'foot',
          snapToRoads: false,
          points: [
            { lat: 36.7538, lon: 3.0588 },
            { lat: 36.757, lon: 3.063 }
          ]
        })
      })
    ).json();
    assert.ok(trkRes.alert.coverage.visitedCount >= 1 || trkRes.alert.coverage.clearedCount >= 1);

    // 9. Operational update -> UPDATED + Update CAP 1.2 validation
    const updRes = await (
      await fetch(`${base}/api/alerts/${alertId}`, {
        method: 'PATCH',
        headers: opHeaders,
        body: JSON.stringify({ clothing: 'سترة حمراء + حقيبة زرقاء' })
      })
    ).json();
    assert.equal(updRes.alert.status, 'UPDATED');
    const updateCapXml = await (await fetch(`${base}/api/alerts/${alertId}/cap`, { headers: apprHeaders })).text();
    assert.equal(validateCapXml(updateCapXml).valid, true);
    assert.ok(updateCapXml.includes('<msgType>Update</msgType>'));

    // 10. Resolve FOUND_SAFE + Cancel CAP 1.2 + Audit trail
    const resDone = await (
      await fetch(`${base}/api/alerts/${alertId}/resolve`, {
        method: 'POST',
        headers: apprHeaders,
        body: JSON.stringify({ resolutionType: 'FOUND_SAFE' })
      })
    ).json();
    assert.equal(resDone.alert.status, 'RESOLVED');

    const cancelCapXml = await (await fetch(`${base}/api/alerts/${alertId}/cap`, { headers: apprHeaders })).text();
    assert.equal(validateCapXml(cancelCapXml).valid, true);
    assert.ok(cancelCapXml.includes('<msgType>Cancel</msgType>'));

    const audit = await (await fetch(`${base}/api/alerts/${alertId}/audit`, { headers: apprHeaders })).json();
    assert.ok(audit.audit.length >= 6);

    return { ok: true, alertId, auditCount: audit.audit.length, isDrill };
  } finally {
    await new Promise((r) => server.close(r));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  Promise.all([runFullE2EDemo({ isDrill: false }), runFullE2EDemo({ isDrill: true })])
    .then(([prod, drill]) => {
      console.log('E2E Production & Drill Demo Passed:', JSON.stringify({ prod, drill }));
      process.exit(0);
    })
    .catch((err) => {
      console.error('E2E Demo Failed:', err);
      process.exit(1);
    });
}

module.exports = { runFullE2EDemo };
