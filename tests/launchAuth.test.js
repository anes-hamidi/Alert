const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { hashPassword, signAccessToken } = require('../lib/auth');

const LAUNCH_PAYLOAD = {
  childName: 'اختبار المصادقة',
  age: 6,
  contactPhone: '104',
  lat: 36.7538,
  lon: 3.0588,
  radiusKm: 3
};

async function withEnforcedAuthApp(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nidaa-launch-auth-'));
  const appCtx = await createApp({
    storageDriver: 'json',
    storePath: path.join(tmpDir, 'store.json'),
    redisUrl: '',
    enforceAuth: true,
    requireTwoPersonApproval: true,
    requirePreapprovedWorkstation: true,
    seedDemoDevices: false,
    logLevel: 'silent'
  });
  const server = appCtx.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, appCtx });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await appCtx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Manager authentication: alert creation and final activation are rejected without a manager session', async () => {
  await withEnforcedAuthApp(async ({ base }) => {
    // Launching a new alert requires an authenticated manager (JWT + MFA + preapproved workstation).
    const createRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(LAUNCH_PAYLOAD)
    });
    assert.equal(createRes.status, 401);

    // Final activation (the actual siren launch) must also be authenticated.
    const approveRes = await fetch(`${base}/api/alerts/ALERT-MISSING/approve`, { method: 'POST' });
    assert.equal(approveRes.status, 401);
  });
});

test('Manager authentication: a non-manager (volunteer) session cannot launch or activate alerts', async () => {
  await withEnforcedAuthApp(async ({ base, appCtx }) => {
    const volunteer = await appCtx.repo.createUser({
      email: 'volunteer-launch@nidaa.dz',
      fullName: 'Volunteer Launch Check',
      passwordHash: hashPassword('StrongVolPass!23'),
      role: 'volunteer'
    });
    const volunteerToken = signAccessToken(volunteer, appCtx.config, { mfaVerified: false });
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${volunteerToken}`
    };

    const createRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers,
      body: JSON.stringify(LAUNCH_PAYLOAD)
    });
    assert.equal(createRes.status, 403);

    const approveRes = await fetch(`${base}/api/alerts/ALERT-MISSING/approve`, {
      method: 'POST',
      headers
    });
    assert.equal(approveRes.status, 403);
  });
});
