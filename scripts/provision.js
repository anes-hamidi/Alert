/**
 * Provision initial admin, operator, approver, and preapproved workstations from ENV variables.
 * Never embeds hardcoded production credentials in source code.
 */

const { loadConfig } = require('../lib/config');
const { createPool, closePool } = require('../db/postgres');
const { JsonRepository, PostgresRepository } = require('../db/repository');
const { hashPassword, hashWorkstationSecret } = require('../lib/auth');
const { generateTotpSecret, encryptTotpSecret, buildOtpAuthUri } = require('../lib/totp');

async function main() {
  const cfg = loadConfig();
  const repo = cfg.storageDriver === 'postgres'
    ? (createPool(cfg.databaseUrl, cfg.pgPoolMax), new PostgresRepository())
    : new JsonRepository({ seedDemoDevices: cfg.seedDemoDevices });

  try {
    const workstations = [
      {
        id: 'WS-ADMIN-CMD',
        code: '16-CMD',
        name: 'محطة المدير والقيادة الوطنية — الجزائر',
        wilayaCode: '16',
        ipAllowlist: ['127.0.0.1', '::1'],
        secret: process.env.PROVISION_ADMIN_WS_SECRET || require('crypto').randomBytes(16).toString('hex')
      },
      {
        id: 'WS-ALGIERS-HQ',
        code: '16-HQ',
        name: 'مركز العمليات الرئيسي — الجزائر العاصمة',
        wilayaCode: '16',
        ipAllowlist: ['127.0.0.1', '::1'],
        secret: process.env.PROVISION_WS1_SECRET || require('crypto').randomBytes(16).toString('hex')
      },
      {
        id: 'WS-ORAN-OPS',
        code: '31-OPS',
        name: 'محطة العمليات الجهوية — وهران',
        wilayaCode: '31',
        ipAllowlist: ['127.0.0.1', '::1'],
        secret: process.env.PROVISION_WS2_SECRET || require('crypto').randomBytes(16).toString('hex')
      },
      {
        id: 'WS-CONSTANTINE-OPS',
        code: '25-OPS',
        name: 'محطة العمليات الجهوية — قسنطينة',
        wilayaCode: '25',
        ipAllowlist: ['127.0.0.1', '::1'],
        secret: process.env.PROVISION_WS3_SECRET || require('crypto').randomBytes(16).toString('hex')
      }
    ];

    for (const ws of workstations) {
      await repo.upsertWorkstation({
        id: ws.id,
        code: ws.code,
        name: ws.name,
        wilayaCode: ws.wilayaCode,
        ipAllowlist: ws.ipAllowlist,
        secretHash: hashWorkstationSecret(ws.secret, cfg.workstationSigningSecret),
        isPreapproved: true,
        isActive: true
      }, { actorRole: 'cli_provision' });
      console.log(`Provisioned preapproved workstation ${ws.id} (${ws.code}) — Wilaya ${ws.wilayaCode}`);
    }

    const accounts = [
      {
        email: process.env.PROVISION_ADMIN_EMAIL || 'admin@nidaa.dz',
        fullName: 'المدير العام للنظام',
        role: 'admin',
        workstationId: 'WS-ADMIN-CMD',
        homeWilaya: '16',
        password: process.env.PROVISION_ADMIN_PASSWORD
      },
      {
        email: process.env.PROVISION_OPERATOR_EMAIL || 'operator@nidaa.dz',
        fullName: 'مشغل العمليات — الجزائر',
        role: 'authority_operator',
        workstationId: 'WS-ALGIERS-HQ',
        homeWilaya: '16',
        password: process.env.PROVISION_OPERATOR_PASSWORD
      },
      {
        email: process.env.PROVISION_APPROVER_EMAIL || 'approver@nidaa.dz',
        fullName: 'المُعتمد الرئيسي — الجزائر',
        role: 'authority_approver',
        workstationId: 'WS-ORAN-OPS',
        homeWilaya: '31',
        password: process.env.PROVISION_APPROVER_PASSWORD
      }
    ];

    for (const acc of accounts) {
      if (!acc.password) {
        console.log(`Skipped ${acc.email}: set PROVISION_*_PASSWORD env var to provision.`);
        continue;
      }
      const existing = await repo.getUserByEmail(acc.email);
      if (existing) {
        console.log(`User ${acc.email} already exists.`);
        continue;
      }
      const secret = generateTotpSecret();
      await repo.createUser({
        email: acc.email,
        fullName: acc.fullName,
        passwordHash: hashPassword(acc.password),
        role: acc.role,
        workstationId: acc.workstationId,
        homeWilaya: acc.homeWilaya,
        totpSecretEnc: encryptTotpSecret(secret, cfg.totpEncryptionKey),
        totpEnabled: true,
        mfaRequired: true
      });
      console.log(`Provisioned ${acc.role}: ${acc.email} | Secret: ${secret} | TOTP URI: ${buildOtpAuthUri({ accountName: acc.email, secret })}`);
    }
  } finally {
    if (cfg.storageDriver === 'postgres') await closePool();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
