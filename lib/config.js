/**
 * Environment-driven runtime configuration with strict production secret checks.
 */

require('dotenv').config();

const crypto = require('crypto');

function boolEnv(name, defaultVal) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultVal;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function numEnv(name, defaultVal) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : defaultVal;
}

const NODE_ENV = process.env.NODE_ENV || 'development';
const isProd = NODE_ENV === 'production';

// Ephemeral random secrets ONLY for non-production / test runs when unset.
// Never hardcoded static secrets! Production fails fast if missing.
function requireSecret(name) {
  const val = process.env[name];
  if (val && !val.startsWith('CHANGE_ME_')) {
    return val;
  }
  if (isProd) {
    throw new Error(`Missing required production environment secret: ${name}`);
  }
  if (!requireSecret._ephemeral) {
    requireSecret._ephemeral = new Map();
  }
  if (!requireSecret._ephemeral.has(name)) {
    requireSecret._ephemeral.set(name, crypto.randomBytes(32).toString('hex'));
  }
  return requireSecret._ephemeral.get(name);
}

function loadConfig() {
  const corsRaw = process.env.CORS_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000';
  const corsOrigins = corsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const storageDriver =
    process.env.STORAGE_DRIVER ||
    (process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('CHANGE_ME_') ? 'postgres' : 'json');

  return {
    nodeEnv: NODE_ENV,
    isProd,
    port: numEnv('PORT', 3000),
    logLevel: process.env.LOG_LEVEL || 'info',
    storageDriver,
    databaseUrl: process.env.DATABASE_URL || '',
    pgPoolMax: numEnv('PG_POOL_MAX', 20),
    redisUrl: process.env.REDIS_URL || '',
    redisKeyPrefix: process.env.REDIS_KEY_PREFIX || 'nidaa',
    enforceAuth: boolEnv('ENFORCE_AUTH', true),
    requireTwoPersonApproval: boolEnv('REQUIRE_TWO_PERSON_APPROVAL', true),
    requirePreapprovedWorkstation: boolEnv('REQUIRE_PREAPPROVED_WORKSTATION', true),
    seedDemoDevices: boolEnv('SEED_DEMO_DEVICES', !isProd),
    jwtAccessSecret: requireSecret('JWT_ACCESS_SECRET'),
    jwtRefreshSecret: requireSecret('JWT_REFRESH_SECRET'),
    jwtAccessTtlSec: numEnv('JWT_ACCESS_TTL_SEC', 900),
    jwtRefreshTtlSec: numEnv('JWT_REFRESH_TTL_SEC', 604800),
    totpEncryptionKey: requireSecret('TOTP_ENCRYPTION_KEY'),
    workstationSigningSecret: requireSecret('WORKSTATION_SIGNING_SECRET'),
    corsOrigins,
    rateLimitIpMax: numEnv('RATE_LIMIT_IP_MAX', 120),
    rateLimitIpWindowSec: numEnv('RATE_LIMIT_IP_WINDOW_SEC', 60),
    rateLimitDeviceMax: numEnv('RATE_LIMIT_DEVICE_MAX', 60),
    rateLimitDeviceWindowSec: numEnv('RATE_LIMIT_DEVICE_WINDOW_SEC', 60),
    radiusMinKm: numEnv('RADIUS_MIN_KM', 0.5),
    radiusUiDefaultMaxKm: numEnv('RADIUS_UI_DEFAULT_MAX_KM', 25),
    radiusHardCapKm: numEnv('RADIUS_HARD_CAP_KM', 50)
  };
}

module.exports = {
  loadConfig,
  boolEnv,
  numEnv
};
