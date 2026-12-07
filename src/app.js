/**
 * Production-hardened Express API for Nidaa Aman (Phase 0 Foundations).
 */

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const pinoHttp = require('pino-http');

const { loadConfig } = require('../lib/config');
const { createLogger } = require('../lib/logger');
const { createPool, checkPostgresHealth, closePool } = require('../db/postgres');
const { createRedisClient } = require('../db/redis');
const { JsonRepository, PostgresRepository } = require('../db/repository');
const {
  TERRAIN_TYPES,
  evaluateGeofence,
  partitionDevicesByGeofence,
  generateSearchSectors,
  evaluateSearchCoverage
} = require('../lib/geofence');
const {
  fetchOsmUrbanContext,
  selectSeedsFromOsm,
  buildFallbackUrbanSeeds,
  extractPerimeterExits,
  buildFallbackPerimeterExits
} = require('../lib/urbanPartition');
const {
  ALGERIA_BOUNDS,
  ALGERIA_WILAYAS,
  isInsideAlgeria,
  findNearestWilaya
} = require('../lib/algeriaGeo');
const { snapTrackToRealRoads } = require('../lib/roadMatcher');
const { buildCapXml } = require('../lib/cap');
const { computeRadiusPolicy, validateRequestedRadiusKm } = require('../lib/radiusPolicy');
const { StateTransitionError } = require('../lib/alertStateMachine');
const { processIncomingSighting } = require('../lib/sightings');
const { processSecureImageUpload, ObjectStorageAdapter } = require('../lib/uploads');
const { runRetentionSweep } = require('../lib/retention');
const { createMetricsRegistry } = require('../lib/metrics');
const { PushAdapter } = require('../lib/delivery/pushAdapter');
const { SmsAdapter } = require('../lib/delivery/smsAdapter');
const { CbcAdapter } = require('../lib/delivery/cbcAdapter');
const { DeliveryCoordinator } = require('../lib/delivery/coordinator');
const { buildTopicsForAlert, quantizeCoarseLocation } = require('../lib/targeting');
const { createEnrichmentSystem } = require('../workers/enrichmentWorker');
const { runCorridorWorker } = require('../workers/turfWorker');
const pythonPerimeterEngine = require('../services/pythonPerimeterEngine');
const {
  generateTotpSecret,
  verifyTotpCode,
  buildOtpAuthUri,
  encryptTotpSecret,
  decryptTotpSecret
} = require('../lib/totp');
const {
  PRIVILEGED_MFA_ROLES,
  hashPassword,
  verifyPassword,
  hashToken,
  signAccessToken,
  createRefreshTokenPair,
  hashWorkstationSecret,
  verifyWorkstationSecret,
  extractClientIp,
  ipMatchesAllowlist,
  createAuthMiddleware
} = require('../lib/auth');
const {
  validateWith,
  loginSchema,
  refreshSchema,
  totpVerifySchema,
  createUserSchema,
  registerWorkstationSchema,
  approveWorkstationSchema,
  createAlertSchema,
  resolveAlertSchema,
  patchAlertSchema,
  radiusPolicyQuerySchema,
  urbanPreviewQuerySchema,
  createSightingSchema,
  patchSightingSchema,
  createTrackSchema,
  patchSectorSchema,
  patchExitSchema,
  createVolunteerSchema,
  patchVolunteerSchema,
  createVolunteerRequestSchema,
  respondVolunteerRequestSchema,
  deviceLocationSchema
} = require('../lib/validation');

async function resolveUrbanPartitionSeeds(lat, lon, radiusKm, options = {}) {
  const elements = await fetchOsmUrbanContext(lat, lon, radiusKm);

  // External Python search perimeter engine v2: age/speed based perimeter,
  // radius override matching the alert, boundary crossings, balanced sectors
  // and clipped road statistics -- all in a single Python process.
  let pythonPerimeter = null;
  let pythonRoadIntersections = null;
  let pythonSegments = null;
  let engineSeeds = null;
  let engineExits = null;
  let engineRoadStats = null;
  try {
    const pythonRoads = elements?._roadNetworkGeoJSON?.features || [];
    const ageYears = Number(options.ageYears ?? 7);
    const minutesElapsed = Number(options.minutesElapsed ?? 30);
    const avgSpeedMpm = Number(options.avgSpeedMpm);
    const pipeline = await pythonPerimeterEngine.runPerimeterPipeline({
      ageYears: Number.isFinite(ageYears) && ageYears >= 0 ? ageYears : 7,
      ...(Number.isFinite(avgSpeedMpm) && avgSpeedMpm > 0 ? { avgSpeedMpm } : {}),
      minutesElapsed: Number.isFinite(minutesElapsed) && minutesElapsed >= 0 ? minutesElapsed : 30,
      epicentre: { lat, lon },
      transportMode: options.transportMode || 'foot',
      radiusKm: Number(radiusKm),
      roads: pythonRoads
    });
    pythonPerimeter = pipeline;
    pythonRoadIntersections = pipeline;
    pythonSegments = pipeline.geographicSegments;

    // Engine sectors are balanced by road length (bearing ranges). Their seed
    // points drive the coverage Voronoi cells so operational sectors follow the
    // engine's road-weighted division instead of an unrelated geometric grid.
    if (Array.isArray(pipeline.searchSectors) && pipeline.searchSectors.length >= 4) {
      engineSeeds = pipeline.searchSectors.map((sector) => ({
        x: sector.seedX,
        y: sector.seedY,
        name: sector.zoneName,
        terrain: sector.terrain,
        landmarks: []
      }));
    }
    // Boundary crossings are the real exit roads; prefer them over the legacy
    // OSRM probe fallback when the engine found enough of them.
    if (Array.isArray(pipeline.exits) && pipeline.exits.length >= 3) {
      engineExits = pipeline.exits;
    }
    if (pipeline.roadStats && Number(pipeline.roadStats.totalSegments) > 0) {
      engineRoadStats = pipeline.roadStats;
    }
  } catch (err) {
    // External Python perimeter engine unavailable -> keep legacy behavior.
    pythonPerimeter = null;
    pythonRoadIntersections = null;
    pythonSegments = null;
    engineSeeds = null;
    engineExits = null;
    engineRoadStats = null;
  }

  if (
    elements &&
    (elements.length > 0 ||
      (elements._osrmExits && elements._osrmExits.length > 0) ||
      (elements._nearestRoads && elements._nearestRoads.length > 0))
  ) {
    return {
      urbanSeeds: engineSeeds || selectSeedsFromOsm(elements, lat, lon, radiusKm),
      exits: engineExits || extractPerimeterExits(lat, lon, radiusKm, elements),
      nearestRoads: Array.isArray(elements._nearestRoads) ? elements._nearestRoads : [],
      roadNetworkGeoJSON: elements._roadNetworkGeoJSON || { type: 'FeatureCollection', features: [] },
      roadStats: engineRoadStats || elements._roadStats || null,
      partitionSource: engineSeeds ? 'python_engine' : 'osm_roads',
      engineSectors: pythonPerimeter?.searchSectors || [],
      pythonPerimeter,
      pythonRoadIntersections,
      pythonSegments
    };
  }
  return {
    urbanSeeds: engineSeeds || buildFallbackUrbanSeeds(radiusKm),
    exits: engineExits || buildFallbackPerimeterExits(lat, lon, radiusKm),
    nearestRoads: [],
    roadNetworkGeoJSON: { type: 'FeatureCollection', features: [] },
    roadStats: engineRoadStats,
    partitionSource: engineSeeds ? 'python_engine' : 'urban_arterial',
    engineSectors: pythonPerimeter?.searchSectors || [],
    pythonPerimeter,
    pythonRoadIntersections,
    pythonSegments
  };
}

async function createApp(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const logger = overrides.logger || createLogger(config.logLevel);

  let repo = overrides.repo;
  if (!repo) {
    if (config.storageDriver === 'postgres') {
      createPool(config.databaseUrl, config.pgPoolMax);
      repo = new PostgresRepository();
    } else {
      repo = new JsonRepository({
        storePath: overrides.storePath,
        seedDemoDevices: config.seedDemoDevices
      });
    }
  }

  const redis = overrides.redis || (await createRedisClient(config.redisUrl, config.redisKeyPrefix));

  const app = express();
  app.disable('x-powered-by');

  // Security headers (CSP tuned to permit local MapLibre blob workers & tile servers in the UI)
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false
    })
  );

  // Strict CORS allowlist
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin) return cb(null, true); // same-origin / curl / mobile
        if (config.corsOrigins.includes(origin)) return cb(null, true);
        return cb(new Error('CORS_ORIGIN_NOT_ALLOWED'));
      },
      credentials: true
    })
  );

  // Request ID + structured logging
  app.use((req, res, next) => {
    const reqId = req.headers['x-request-id'] || crypto.randomUUID();
    req.id = String(reqId);
    res.setHeader('x-request-id', req.id);
    next();
  });
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      autoLogging: {
        ignore: (req) => req.url === '/api/health'
      }
    })
  );

  app.use(express.json({ limit: '2mb' }));

  const { attachOptionalAuth, requireAuth, requirePermission, requirePreapprovedWorkstation } =
    createAuthMiddleware({ config, repo });
  app.use(attachOptionalAuth);

  // Redis-backed IP + Device rate limiters
  function createRateLimiter({ max, windowSec, keyFn }) {
    return async (req, res, next) => {
      try {
        const key = keyFn(req);
        if (!key) return next();
        const { count, ttlSec } = await redis.incrementRateWindow(key, windowSec);
        res.setHeader('X-RateLimit-Limit', max);
        res.setHeader('X-RateLimit-Remaining', Math.max(0, max - count));
        if (count > max) {
          res.setHeader('Retry-After', ttlSec);
          return res.status(429).json({ error: 'تم تجاوز الحد المسموح للطلبات، حاول لاحقاً' });
        }
        return next();
      } catch {
        return next();
      }
    };
  }

  const ipRateLimit = createRateLimiter({
    max: config.rateLimitIpMax,
    windowSec: config.rateLimitIpWindowSec,
    keyFn: (req) => `rl:ip:${extractClientIp(req)}`
  });

  const deviceRateLimit = createRateLimiter({
    max: config.rateLimitDeviceMax,
    windowSec: config.rateLimitDeviceWindowSec,
    keyFn: (req) => {
      const devId = req.body?.deviceId || req.headers['x-device-id'] || req.query?.deviceId;
      return devId ? `rl:dev:${String(devId)}` : null;
    }
  });

  app.use('/api/', ipRateLimit);

  function auditContext(req) {
    return {
      actorUserId: req.user?.id && req.user.id !== 'dev-bypass' ? req.user.id : null,
      actorRole: req.user?.role || 'public',
      workstationId: req.workstation?.id || req.user?.workstationId || null,
      ipAddress: extractClientIp(req),
      requestId: req.id
    };
  }

  const PRIVILEGED_PII_ROLES = new Set(['admin', 'authority_operator', 'authority_approver']);

  function isPrivilegedPiiUser(role) {
    if (!config.enforceAuth) return true;
    return Boolean(role && PRIVILEGED_PII_ROLES.has(role));
  }

  function sanitizeDeviceForRole(d, privileged) {
    if (!d || privileged) return d;
    const base = { ...d };
    delete base.contact;
    delete base.phone;
    delete base.pushToken;
    if (Number.isFinite(Number(base.lat)) && Number.isFinite(Number(base.lon))) {
      const coarse = quantizeCoarseLocation(base.lat, base.lon);
      base.lat = coarse.lat;
      base.lon = coarse.lon;
      base.locationCoarse = true;
    }
    return base;
  }

  function sanitizeVolunteerForRole(v, privileged) {
    if (!v || privileged) return v;
    const base = { ...v };
    delete base.contact;
    delete base.phone;
    if (Number.isFinite(Number(base.lat)) && Number.isFinite(Number(base.lon))) {
      const coarse = quantizeCoarseLocation(base.lat, base.lon);
      base.lat = coarse.lat;
      base.lon = coarse.lon;
      base.locationCoarse = true;
    }
    return base;
  }

  function sanitizeSseData(eventName, data, privileged) {
    if (privileged || !data) return data;
    if (eventName === 'devices_updated' && Array.isArray(data.devices)) {
      return { ...data, devices: data.devices.map((d) => sanitizeDeviceForRole(d, false)) };
    }
    if (eventName === 'volunteers_updated' && Array.isArray(data.volunteers)) {
      return { ...data, volunteers: data.volunteers.map((v) => sanitizeVolunteerForRole(v, false)) };
    }
    return data;
  }

  // SSE clients & Redis pub/sub + Stream replay bridge
  const sseClients = new Set();

  function writeSseFrame(eventName, data, streamId = null) {
    const idPrefix = streamId ? `id: ${streamId}\n` : '';
    let privFrame = null;
    let pubFrame = null;
    for (const client of sseClients) {
      try {
        const isAlertPriv = client.role && PRIVILEGED_PII_ROLES.has(client.role);
        if (
          eventName === 'alert_triggered' ||
          eventName === 'alert_updated' ||
          eventName === 'alert_resolved'
        ) {
          const st = data?.alert?.status;
          if (!isAlertPriv && st && !['ACTIVE', 'UPDATED', 'RESOLVED'].includes(st)) {
            continue;
          }
        }
        const isPiiPriv = isPrivilegedPiiUser(client.role);
        if (isPiiPriv) {
          if (!privFrame) privFrame = `${idPrefix}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
          client.res.write(privFrame);
        } else {
          if (!pubFrame) {
            const safeData = sanitizeSseData(eventName, data, false);
            pubFrame = `${idPrefix}event: ${eventName}\ndata: ${JSON.stringify(safeData)}\n\n`;
          }
          client.res.write(pubFrame);
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }

  await redis.subscribe('events', (rawMsg) => {
    try {
      const parsed = JSON.parse(rawMsg);
      if (parsed && parsed.eventName) {
        writeSseFrame(parsed.eventName, parsed.data, parsed.streamId || null);
      }
    } catch {
      // ignore malformed event
    }
  });

  async function broadcastEvent(eventName, data) {
    const envelope = { eventName, data };
    const streamId = await redis.appendStreamEvent('sse_events', JSON.stringify(envelope), 500);
    await redis.publish('events', JSON.stringify({ ...envelope, streamId }));
    return streamId;
  }

  // Observability metrics, delivery layer, & async urban enrichment worker
  const metrics = overrides.metrics || createMetricsRegistry();
  const uploadStorage = overrides.uploadStorage || new ObjectStorageAdapter();
  const pushAdapter = overrides.pushAdapter || new PushAdapter();
  const smsAdapter = overrides.smsAdapter || new SmsAdapter();
  const cbcAdapter = overrides.cbcAdapter || new CbcAdapter();
  const deliveryCoordinator = new DeliveryCoordinator({
    repo,
    pushAdapter,
    smsAdapter,
    cbcAdapter,
    escalationSec: overrides.escalationSec ?? 30,
    metrics
  });

  const enrichmentSystem = createEnrichmentSystem({
    redisUrl: config.redisUrl,
    redisClient: redis,
    repo,
    resolveUrbanFn: resolveUrbanPartitionSeeds,
    logger,
    onEnriched: async (updatedAlert) => {
      await broadcastEvent('alert_updated', { alert: updatedAlert });
    }
  });

  // Track HTTP 4xx/5xx error counts
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode >= 400) {
        metrics.recordHttpError(req.method, res.statusCode);
      }
    });
    next();
  });

  // ---- Health, Readiness & Prometheus Metrics ----
  app.get('/api/health', async (_req, res) => {
    const pgHealth =
      config.storageDriver === 'postgres' ? await checkPostgresHealth().catch(() => ({ ok: false })) : { ok: true, driver: 'json' };
    const redisPing = await redis.ping().catch(() => 'ERR');
    res.json({
      status: 'ok',
      storageDriver: repo.driver,
      postgres: pgHealth,
      redis: redisPing === 'PONG' ? redis.mode : 'error',
      connectedStreams: sseClients.size,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/ready', async (_req, res) => {
    const pgHealth =
      config.storageDriver === 'postgres' ? await checkPostgresHealth().catch(() => ({ ok: false })) : { ok: true, driver: 'json' };
    const redisPing = await redis.ping().catch(() => null);
    const ready = Boolean(pgHealth.ok && redisPing === 'PONG');
    res.status(ready ? 200 : 503).json({
      ready,
      postgres: pgHealth,
      redis: redisPing === 'PONG' ? 'ok' : 'down'
    });
  });

  app.get('/metrics', async (_req, res) => {
    metrics.setSseClients(sseClients.size);
    metrics.setQueueDepth(await enrichmentSystem.getDepth());
    res.setHeader('Content-Type', metrics.register.contentType);
    res.send(await metrics.register.metrics());
  });

  app.post('/api/uploads/photo', deviceRateLimit, async (req, res) => {
    try {
      const dataUrl = req.body?.photoDataUrl;
      const result = await processSecureImageUpload({
        base64OrDataUrl: dataUrl,
        storage: uploadStorage
      });
      return res.status(201).json({ upload: result });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
    }
  });

  app.post('/api/admin/retention-sweep', requirePermission('*', { requireMfa: true }), async (req, res) => {
    const summary = await runRetentionSweep(repo, req.body || {});
    return res.json({ summary });
  });

  app.get('/api/algeria/wilayas', (_req, res) => {
    res.json({ bounds: ALGERIA_BOUNDS, wilayas: ALGERIA_WILAYAS });
  });

  app.get('/api/policy/radius', validateWith(radiusPolicyQuerySchema, 'query'), (req, res) => {
    const policy = computeRadiusPolicy({
      ...req.validated.query,
      minKm: config.radiusMinKm,
      uiDefaultMaxKm: config.radiusUiDefaultMaxKm,
      hardCapKm: config.radiusHardCapKm
    });
    res.json(policy);
  });

  app.get('/api/qr', async (req, res) => {
    try {
      const text = String(req.query.text || `http://${req.headers.host || 'localhost:3000'}/volunteer`).trim();
      if (!text || text.length > 500) {
        return res.status(400).json({ error: 'نص الرابط غير صالح' });
      }
      if (req.query.format === 'svg') {
        const svg = await QRCode.toString(text, {
          type: 'svg',
          width: 340,
          margin: 2,
          color: { dark: '#0b111e', light: '#ffffff' }
        });
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        return res.send(svg);
      }
      const dataUrl = await QRCode.toDataURL(text, {
        width: 420,
        margin: 2,
        color: { dark: '#0b111e', light: '#ffffff' }
      });
      return res.json({ text, dataUrl });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ---- Authentication, MFA & Preapproved Workstations ----
  app.post('/api/auth/login', validateWith(loginSchema), async (req, res) => {
    const { email, password, totpCode, workstationId } = req.validated.body;
    const user = await repo.getUserByEmail(email);
    if (!user || !user.isActive || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
    }

    // Bind and validate preapproved workstation if provided or assigned
    const targetWsId = workstationId || user.workstationId;
    let boundWs = null;
    if (targetWsId) {
      const ws = await repo.getWorkstationById(targetWsId);
      if (!ws || !ws.isActive || !ws.isPreapproved) {
        return res.status(403).json({
          error: 'محطة العمل غير معتمدة أو معطّلة',
          code: 'WORKSTATION_NOT_PREAPPROVED'
        });
      }
      if (!ipMatchesAllowlist(extractClientIp(req), ws.ipAllowlist)) {
        return res.status(403).json({ error: 'عنوان IP غير مخوّل لهذه المحطة' });
      }
      boundWs = ws;
    }

    let mfaVerified = !PRIVILEGED_MFA_ROLES.has(user.role);
    if (PRIVILEGED_MFA_ROLES.has(user.role) && user.totpEnabled && user.totpSecretEnc) {
      if (!totpCode) {
        return res.status(401).json({
          error: 'رمز التحقق الثنائي (TOTP) مطلوب',
          mfaRequired: true
        });
      }
      const secret = decryptTotpSecret(user.totpSecretEnc, config.totpEncryptionKey);
      if (!verifyTotpCode(secret, totpCode)) {
        return res.status(401).json({ error: 'رمز التحقق الثنائي غير صحيح أو منتهي الصلاحية' });
      }
      mfaVerified = true;
    }

    const accessToken = signAccessToken(user, config, {
      mfaVerified,
      workstationId: boundWs ? boundWs.id : user.workstationId
    });
    const refresh = createRefreshTokenPair();
    const refreshExpires = new Date(Date.now() + config.jwtRefreshTtlSec * 1000).toISOString();
    await repo.storeRefreshToken({
      userId: user.id,
      tokenHash: refresh.hash,
      expiresAt: refreshExpires,
      issuedIp: extractClientIp(req)
    });

    await repo.recordAudit({
      actorUserId: user.id,
      actorRole: user.role,
      workstationId: boundWs ? boundWs.id : user.workstationId,
      ipAddress: extractClientIp(req),
      requestId: req.id,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: user.id,
      details: { mfaVerified }
    });
    return res.json({
      accessToken,
      refreshToken: refresh.raw,
      expiresInSec: config.jwtAccessTtlSec,
      mfaVerified,
      mfaEnrollmentRequired: PRIVILEGED_MFA_ROLES.has(user.role) && !user.totpEnabled,
      workstation: boundWs ? { id: boundWs.id, code: boundWs.code, name: boundWs.name, wilayaCode: boundWs.wilayaCode } : null,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        workstationId: boundWs ? boundWs.id : user.workstationId,
        totpEnabled: user.totpEnabled
      }
    });
  });

  app.post('/api/auth/refresh', validateWith(refreshSchema), async (req, res) => {
    const tokenHash = hashToken(req.validated.body.refreshToken);
    const rec = await repo.consumeRefreshToken(tokenHash);
    if (!rec) {
      return res.status(401).json({ error: 'رمز التحديث غير صالح أو منتهي' });
    }
    const user = await repo.getUserById(rec.userId);
    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'المستخدم غير نشط' });
    }
    const nextRefresh = createRefreshTokenPair();
    await repo.storeRefreshToken({
      userId: user.id,
      tokenHash: nextRefresh.hash,
      expiresAt: new Date(Date.now() + config.jwtRefreshTtlSec * 1000).toISOString(),
      issuedIp: extractClientIp(req)
    });
    const accessToken = signAccessToken(user, config, {
      mfaVerified: !PRIVILEGED_MFA_ROLES.has(user.role) || user.totpEnabled,
      workstationId: user.workstationId
    });
    return res.json({ accessToken, refreshToken: nextRefresh.raw, expiresInSec: config.jwtAccessTtlSec });
  });

  app.post('/api/auth/mfa/enroll', requireAuth, async (req, res) => {
    const user = await repo.getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
    const secret = generateTotpSecret();
    await repo.updateUserMfa(user.id, {
      totpSecretEnc: encryptTotpSecret(secret, config.totpEncryptionKey),
      totpEnabled: false
    });
    return res.json({
      secret,
      otpauthUri: buildOtpAuthUri({ accountName: user.email, secret })
    });
  });

  app.post('/api/auth/mfa/verify', requireAuth, validateWith(totpVerifySchema), async (req, res) => {
    const user = await repo.getUserById(req.user.id);
    if (!user || !user.totpSecretEnc) {
      return res.status(400).json({ error: 'لم يتم بدء إعداد التحقق الثنائي لهذا الحساب' });
    }
    const secret = decryptTotpSecret(user.totpSecretEnc, config.totpEncryptionKey);
    if (!verifyTotpCode(secret, req.validated.body.code)) {
      return res.status(400).json({ error: 'رمز التحقق الثنائي غير صحيح' });
    }
    const updated = await repo.updateUserMfa(user.id, { totpEnabled: true });
    const accessToken = signAccessToken(updated, config, {
      mfaVerified: true,
      workstationId: req.user.workstationId || updated.workstationId
    });
    return res.json({ totpEnabled: true, mfaVerified: true, accessToken });
  });

  app.post('/api/users', requirePermission('*', { requireMfa: true }), validateWith(createUserSchema), async (req, res) => {
    const b = req.validated.body;
    const existing = await repo.getUserByEmail(b.email);
    if (existing) return res.status(409).json({ error: 'البريد الإلكتروني مستخدم مسبقاً' });
    const user = await repo.createUser({
      email: b.email,
      fullName: b.fullName,
      phone: b.phone,
      passwordHash: hashPassword(b.password),
      role: b.role,
      workstationId: b.workstationId,
      homeWilaya: b.homeWilaya,
      mfaRequired: PRIVILEGED_MFA_ROLES.has(b.role)
    });
    return res.status(201).json({
      user: { id: user.id, email: user.email, fullName: user.fullName, role: user.role, workstationId: user.workstationId }
    });
  });

  // Multiple Preapproved Workstations API
  app.get('/api/workstations', requirePermission('workstations:read'), async (_req, res) => {
    const workstations = await repo.listWorkstations();
    res.json({ workstations });
  });

  app.post(
    '/api/workstations',
    requirePermission('*', { requireMfa: true }),
    validateWith(registerWorkstationSchema),
    async (req, res) => {
      const b = req.validated.body;
      const ws = await repo.upsertWorkstation(
        {
          id: b.id,
          code: b.code || b.id,
          name: b.name,
          wilayaCode: b.wilayaCode,
          ipAllowlist: b.ipAllowlist || [],
          secretHash: hashWorkstationSecret(b.secret, config.workstationSigningSecret),
          isPreapproved: Boolean(b.isPreapproved),
          approvedBy: b.isPreapproved ? req.user?.id : null,
          isActive: true
        },
        auditContext(req)
      );
      res.status(201).json({ workstation: ws });
    }
  );

  app.patch(
    '/api/workstations/:id/approval',
    requirePermission('alerts:approve', { requireMfa: true }),
    validateWith(approveWorkstationSchema),
    async (req, res) => {
      const updated = await repo.setWorkstationApproval(
        req.params.id,
        {
          ...req.validated.body,
          approvedBy: req.user?.id
        },
        auditContext(req)
      );
      if (!updated) return res.status(404).json({ error: 'محطة العمل غير موجودة' });
      res.json({ workstation: updated });
    }
  );

  // ---- SSE Stream with Heartbeats & Last-Event-ID Replay ----
  app.get('/api/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const client = {
      res,
      deviceId: req.query.deviceId ? String(req.query.deviceId) : null,
      role: req.user?.role || 'public'
    };
    sseClients.add(client);

    const isPrivileged = req.user && PRIVILEGED_PII_ROLES.has(req.user.role);
    const isPiiPrivileged = isPrivilegedPiiUser(req.user?.role);
    const lastEventId = req.headers['last-event-id'] || (req.query.lastEventId ? String(req.query.lastEventId) : null);

    if (lastEventId) {
      const missed = await redis.readStreamSince('sse_events', String(lastEventId)).catch(() => []);
      for (const entry of missed) {
        try {
          const parsed = JSON.parse(entry.payload);
          const st = parsed?.data?.alert?.status;
          if (!isPrivileged && st && !['ACTIVE', 'UPDATED', 'RESOLVED'].includes(st)) continue;
          const safeData = sanitizeSseData(parsed.eventName, parsed.data, isPiiPrivileged);
          res.write(`id: ${entry.id}\nevent: ${parsed.eventName}\ndata: ${JSON.stringify(safeData)}\n\n`);
        } catch {
          // ignore malformed replay item
        }
      }
    } else {
      const [alerts, devices, volunteers] = await Promise.all([
        repo.listAlerts({ includeNonActive: Boolean(isPrivileged || !config.enforceAuth) }),
        repo.listDevices(),
        repo.listVolunteers()
      ]);
      const visibleAlerts = alerts.filter((a) => isPrivileged || a.status === 'ACTIVE' || a.status === 'UPDATED');
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          activeAlerts: visibleAlerts,
          devices: devices.map((d) => sanitizeDeviceForRole(d, isPiiPrivileged)),
          volunteers: volunteers.map((v) => sanitizeVolunteerForRole(v, isPiiPrivileged))
        })}\n\n`
      );
    }

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(client);
    });
  });

  app.get('/api/targeting/topics', (req, res) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.status(400).json({ error: 'lat & lon query params required' });
    }
    const coarse = quantizeCoarseLocation(lat, lon);
    res.json({
      coarse,
      subscribeTopics: [`wilaya:${coarse.wilayaCode}`, `gh:${coarse.geohash5}`]
    });
  });

  // ---- Alerts CRUD & Approval State Machine ----
  app.get('/api/alerts', async (req, res) => {
    const isPrivileged = req.user && ['admin', 'authority_operator', 'authority_approver', 'family_reporter'].includes(req.user.role);
    const alerts = await repo.listAlerts({ includeNonActive: Boolean(isPrivileged || !config.enforceAuth) });
    res.json({ alerts });
  });

  app.post(
    '/api/alerts',
    requirePermission('alerts:create', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(createAlertSchema),
    async (req, res) => {
      try {
        const b = req.validated.body;
        const radCheck = validateRequestedRadiusKm(b.radiusKm, {
          minKm: config.radiusMinKm,
          hardCapKm: config.radiusHardCapKm
        });
        if (!radCheck.valid) {
          return res.status(400).json({ error: radCheck.reason });
        }
        if (!isInsideAlgeria(b.lat, b.lon)) {
          return res.status(400).json({ error: 'النطاق الجغرافي مخصص للتراب الجزائري فقط (خارج حدود الجزائر)' });
        }

        const wilaya = findNearestWilaya(b.lat, b.lon);
        const id = `ALERT-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const insideDevices = await repo.findDevicesNear(b.lat, b.lon, radCheck.radiusKm);
        const allDevices = await repo.listDevices();

        // Non-blocking fast creation: start with fallback geometry, enqueue heavy OSM/MVT/OSRM enrichment
        const created = await repo.createAlertDraft(
          {
            id,
            childName: b.childName,
            age: b.age,
            gender: b.gender,
            description: b.description || 'لا توجد أوصاف إضافية',
            clothing: b.clothing || 'غير محدد',
            areaName: b.areaName || 'النطاق المحدد على الخريطة',
            lastSeenTime: b.lastSeenTime || new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }),
            contactPhone: b.contactPhone,
            urgency: b.urgency,
            isDrill: Boolean(b.isDrill),
            lat: b.lat,
            lon: b.lon,
            radiusKm: radCheck.radiusKm,
            photoDataUrl: b.photoDataUrl && b.photoDataUrl.startsWith('data:image/') ? b.photoDataUrl : '',
            wilayaCode: wilaya.code,
            wilayaName: wilaya.name,
            targetedDeviceCount: insideDevices.length,
            outsideDeviceCount: Math.max(0, allDevices.length - insideDevices.length),
            exits: buildFallbackPerimeterExits(b.lat, b.lon, radCheck.radiusKm),
            nearestRoads: [],
            roadNetworkGeoJSON: { type: 'FeatureCollection', features: [] },
            roadStats: null,
            urbanSeeds: buildFallbackUrbanSeeds(radCheck.radiusKm),
            partitionSource: 'urban_arterial'
          },
          auditContext(req)
        );

        enrichmentSystem.enqueueEnrichment({
          alertId: created.id,
          lat: created.lat,
          lon: created.lon,
          radiusKm: created.radiusKm,
          ageYears: created.age,
          minutesElapsed: 30,
          transportMode: 'foot'
        }).catch(() => {});

        return res.status(201).json({
          alert: created,
          partition: { inside: insideDevices },
          enrichmentQueued: true,
          nextStep: created.isDrill
            ? 'DRAFT_CREATED_READY_FOR_DRILL_ACTIVATION'
            : 'DRAFT_CREATED_SUBMIT_FOR_TWO_PERSON_APPROVAL'
        });
      } catch (err) {
        req.log.error({ err }, 'Error creating alert draft');
        return res.status(500).json({ error: err.message });
      }
    }
  );

  // Step 1 Approval: DRAFT -> PENDING_APPROVAL
  app.post(
    '/api/alerts/:id/submit',
    requirePermission('alerts:submit', { requireMfa: true }),
    requirePreapprovedWorkstation,
    async (req, res) => {
      try {
        const result = await repo.transitionAlertState(
          req.params.id,
          'SUBMIT_FOR_APPROVAL',
          req.user,
          auditContext(req)
        );
        if (!result) return res.status(404).json({ error: 'الإنذار غير موجود' });
        await broadcastEvent('alert_updated', { alert: result.alert });
        return res.json({ alert: result.alert });
      } catch (err) {
        if (err instanceof StateTransitionError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        return res.status(400).json({ error: err.message });
      }
    }
  );

  // Step 2 Final Approval & Activation: PENDING_APPROVAL -> ACTIVE (two distinct people required for non-drill)
  app.post(
    '/api/alerts/:id/approve',
    requirePermission('alerts:approve', { requireMfa: true }),
    requirePreapprovedWorkstation,
    async (req, res) => {
      try {
        const tApproveStart = Date.now();
        const result = await repo.transitionAlertState(
          req.params.id,
          'APPROVE_ACTIVATE',
          req.user,
          {
            ...auditContext(req),
            requireTwoPersonApproval: config.requireTwoPersonApproval
          }
        );
        if (!result) return res.status(404).json({ error: 'الإنذار غير موجود' });

        const devices = await repo.listDevices();
        const insideDevices = await repo.findDevicesNear(result.alert.lat, result.alert.lon, result.alert.radiusKm);
        const delivery = await deliveryCoordinator.dispatchAlert({
          alert: result.alert,
          devices,
          scheduleEscalation: !result.alert.isDrill
        });
        await broadcastEvent('alert_triggered', {
          alert: result.alert,
          topics: buildTopicsForAlert(result.alert),
          targetedDevices: insideDevices.map((d) => d.id)
        });
        metrics.recordTimeToFirstNotification((Date.now() - tApproveStart) / 1000);
        return res.json({ alert: result.alert, partition: { inside: insideDevices }, delivery });
      } catch (err) {
        if (err instanceof StateTransitionError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        return res.status(400).json({ error: err.message });
      }
    }
  );

  app.post(
    '/api/alerts/:id/resolve',
    requirePermission('alerts:approve', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(resolveAlertSchema),
    async (req, res) => {
      try {
        const result = await repo.transitionAlertState(
          req.params.id,
          'RESOLVE',
          req.user,
          { ...auditContext(req), resolutionType: req.validated.body.resolutionType }
        );
        if (!result) return res.status(404).json({ error: 'الإنذار غير موجود' });
        await broadcastEvent('alert_resolved', { alert: result.alert });
        return res.json({ alert: result.alert });
      } catch (err) {
        if (err instanceof StateTransitionError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        return res.status(400).json({ error: err.message });
      }
    }
  );

  app.patch(
    '/api/alerts/:id',
    requirePermission('alerts:update', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(patchAlertSchema),
    async (req, res) => {
      const b = req.validated.body;
      const existing = await repo.getAlertById(req.params.id);
      if (!existing) return res.status(404).json({ error: 'الإنذار غير موجود' });

      if (b.status) {
        try {
          const result = await repo.transitionAlertState(req.params.id, 'RESOLVE', req.user, {
            ...auditContext(req),
            resolutionType: b.status
          });
          await broadcastEvent('alert_resolved', { alert: result.alert });
          return res.json({ alert: result.alert });
        } catch (err) {
          return res.status(err.statusCode || 400).json({ error: err.message });
        }
      }

      const nextLat = b.lat ?? existing.lat;
      const nextLon = b.lon ?? existing.lon;
      if (!isInsideAlgeria(nextLat, nextLon)) {
        return res.status(400).json({ error: 'نقطة البحث الجديدة خارج حدود الجزائر' });
      }

      let nextRadius = existing.radiusKm;
      if (b.radiusKm !== undefined) {
        const radCheck = validateRequestedRadiusKm(b.radiusKm, {
          minKm: config.radiusMinKm,
          hardCapKm: config.radiusHardCapKm
        });
        if (!radCheck.valid) return res.status(400).json({ error: radCheck.reason });
        nextRadius = radCheck.radiusKm;
      }

      const needsRepartition = b.lat !== undefined || b.lon !== undefined || b.radiusKm !== undefined;
      const patch = {};
      if (b.areaName !== undefined) patch.areaName = b.areaName;
      if (b.clothing !== undefined) patch.clothing = b.clothing;
      if (b.description !== undefined) patch.description = b.description;
      if (b.contactPhone !== undefined) patch.contactPhone = b.contactPhone;
      if (b.urgency !== undefined) patch.urgency = b.urgency;

      if (needsRepartition) {
        const wilaya = findNearestWilaya(nextLat, nextLon);
        const urbanMeta = await resolveUrbanPartitionSeeds(nextLat, nextLon, nextRadius, {
          ageYears: existing.age,
          minutesElapsed: 30,
          transportMode: 'foot'
        });
        patch.lat = nextLat;
        patch.lon = nextLon;
        patch.radiusKm = nextRadius;
        patch.wilayaCode = wilaya.code;
        patch.wilayaName = wilaya.name;
        patch.urbanSeeds = urbanMeta.urbanSeeds;
        patch.exits = urbanMeta.exits;
        patch.nearestRoads = urbanMeta.nearestRoads;
        patch.roadNetworkGeoJSON = urbanMeta.roadNetworkGeoJSON;
        patch.roadStats = urbanMeta.roadStats;
        patch.partitionSource = urbanMeta.partitionSource;
        patch.clearedSectors = [];
        patch.securedExits = [];
      }

      const updated = await repo.updateAlertFields(req.params.id, patch, {
        reason: needsRepartition ? 'Epicenter or radius updated' : 'Metadata updated',
        auditCtx: auditContext(req)
      });
      await broadcastEvent('alert_updated', { alert: updated });
      return res.json({ alert: updated });
    }
  );

  app.get('/api/alerts/:id/audit', requirePermission('audit:read'), async (req, res) => {
    const entries = await repo.listAuditLogs({ entityId: req.params.id, limit: 200 });
    res.json({ audit: entries });
  });

  app.get('/api/alerts/:id/cap', requirePermission('cap:read'), async (req, res) => {
    const alert = await repo.getAlertById(req.params.id);
    if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
    const xml = buildCapXml(alert);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    return res.send(xml);
  });

  app.get('/api/urban-preview', validateWith(urbanPreviewQuerySchema, 'query'), async (req, res) => {
    const { lat, lon, radiusKm, age, minutesElapsed, transportMode } = req.validated.query;
    const urbanMeta = await resolveUrbanPartitionSeeds(lat, lon, radiusKm, {
      ageYears: age,
      minutesElapsed,
      transportMode
    });
    const sectors = generateSearchSectors(lat, lon, radiusKm, urbanMeta);
    res.json({
      partitionSource: urbanMeta.partitionSource,
      sectors,
      engineSectors: urbanMeta.engineSectors || [],
      exits: urbanMeta.exits,
      nearestRoads: urbanMeta.nearestRoads,
      roadNetworkGeoJSON: urbanMeta.roadNetworkGeoJSON,
      roadStats: urbanMeta.roadStats,
      pythonPerimeter: urbanMeta.pythonPerimeter || null,
      pythonRoadIntersections: urbanMeta.pythonRoadIntersections || null,
      pythonSegments: urbanMeta.pythonSegments ?? null
    });
  });

  app.post(
    '/api/alerts/:id/repartition',
    requirePermission('alerts:repartition', { requireMfa: true }),
    requirePreapprovedWorkstation,
    async (req, res) => {
      const alert = await repo.getAlertById(req.params.id);
      if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
      const urbanMeta = await resolveUrbanPartitionSeeds(alert.lat, alert.lon, alert.radiusKm, {
        ageYears: alert.age,
        minutesElapsed: 30,
        transportMode: alert.transportMode || 'foot'
      });
      const updated = await repo.updateAlertFields(
        alert.id,
        {
          urbanSeeds: urbanMeta.urbanSeeds,
          exits: urbanMeta.exits,
          nearestRoads: urbanMeta.nearestRoads,
          roadNetworkGeoJSON: urbanMeta.roadNetworkGeoJSON,
          roadStats: urbanMeta.roadStats,
          partitionSource: urbanMeta.partitionSource
        },
        { reason: 'Manual urban repartition', auditCtx: auditContext(req) }
      );
      await broadcastEvent('alert_updated', { alert: updated });
      return res.json({ alert: updated });
    }
  );

  // ---- Sightings, Sectors, Exits, Tracks ----
  app.post('/api/alerts/:id/sightings', deviceRateLimit, validateWith(createSightingSchema), async (req, res) => {
    const alert = await repo.getAlertById(req.params.id);
    if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
    const b = req.validated.body;
    const volunteers = await repo.listVolunteers();
    const isRegisteredVol = Boolean(b.deviceId && volunteers.some((v) => v.deviceId === b.deviceId && v.active));
    const sighting = processIncomingSighting({
      alert,
      lat: b.lat,
      lon: b.lon,
      notes: b.notes,
      deviceId: b.deviceId || 'citizen-app',
      reporterPhone: b.reporterPhone || '',
      photoDataUrl: b.photoDataUrl || '',
      userRole: req.user?.role || 'public',
      isRegisteredVolunteer: isRegisteredVol,
      existingSightings: alert.sightings || [],
      antiAbuseOptions: {
        captchaToken: b.captchaToken,
        deviceAttestation: b.deviceAttestation,
        requireCaptcha: config.requireSightingCaptcha === true,
        requireAttestation: config.requireDeviceAttestation === true
      }
    });
    const result = await repo.addSighting(alert.id, sighting, auditContext(req));
    await broadcastEvent('sighting_reported', { alertId: alert.id, sighting, alert: result.alert });
    res.status(201).json(result);
  });

  app.patch(
    '/api/alerts/:id/sightings/:sightingId',
    requirePermission('sightings:review', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(patchSightingSchema),
    async (req, res) => {
      const result = await repo.updateSightingStatus(
        req.params.id,
        req.params.sightingId,
        req.validated.body.status,
        auditContext(req)
      );
      if (!result) return res.status(404).json({ error: 'الإنذار أو البلاغ غير موجود' });
      await broadcastEvent('alert_updated', { alert: result.alert });
      res.json(result);
    }
  );

  app.patch(
    '/api/alerts/:id/exits/:exitId',
    requirePermission('exits:manage', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(patchExitSchema),
    async (req, res) => {
      const updated = await repo.toggleExit(
        req.params.id,
        req.params.exitId,
        req.validated.body.secured,
        auditContext(req)
      );
      if (!updated) return res.status(404).json({ error: 'الإنذار غير موجود' });
      await broadcastEvent('alert_updated', { alert: updated });
      res.json({ alert: updated });
    }
  );

  app.patch(
    '/api/alerts/:id/sectors/:sectorId',
    requirePermission('sectors:manage', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(patchSectorSchema),
    async (req, res) => {
      const updated = await repo.updateSector(req.params.id, req.params.sectorId, req.validated.body, auditContext(req));
      if (!updated) return res.status(404).json({ error: 'الإنذار غير موجود' });
      await broadcastEvent('alert_updated', { alert: updated });
      res.json({ alert: updated });
    }
  );

  app.post('/api/alerts/:id/ack', deviceRateLimit, async (req, res) => {
    const alert = await repo.getAlertById(req.params.id);
    if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
    const deviceId = String(req.body?.deviceId || 'citizen-app').trim();
    const channel = ['sse', 'push', 'sms', 'cbc'].includes(req.body?.channel) ? req.body.channel : 'sse';
    const status = ['delivered', 'seen'].includes(req.body?.status) ? req.body.status : 'seen';
    try {
      const receipt = await deliveryCoordinator.recordAck({ alert, deviceId, channel, status });
      return res.json({ receipt });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
    }
  });

  app.get('/api/alerts/:id/receipts', requirePermission('alerts:read'), async (req, res) => {
    await repo.recordAudit?.({
      ...auditContext(req),
      action: 'SENSITIVE_DATA_READ',
      entityType: 'delivery_receipts',
      entityId: req.params.id
    });
    const receipts = await repo.listDeliveryReceipts(req.params.id);
    res.json({ receipts });
  });

  app.get('/api/alerts/:id/coverage', async (req, res) => {
    const alert = await repo.getAlertById(req.params.id);
    if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
    const cov = evaluateSearchCoverage(alert);
    if (Array.isArray(alert.tracks) && alert.tracks.length >= 3) {
      const offloaded = await runCorridorWorker(alert.tracks).catch(() => null);
      if (offloaded) {
        cov.corridorGeoJSON = offloaded.corridorGeoJSON;
        cov.corridorAreaKm2 = offloaded.corridorAreaKm2;
      }
    }
    res.json({ coverage: cov });
  });

  app.post(
    '/api/alerts/:id/tracks',
    requirePermission('tracks:create'),
    deviceRateLimit,
    validateWith(createTrackSchema),
    async (req, res) => {
      const alert = await repo.getAlertById(req.params.id);
      if (!alert) return res.status(404).json({ error: 'الإنذار غير موجود' });
      const b = req.validated.body;
      const nowIso = new Date().toISOString();
      const points = b.points.map((p) => ({ lat: p.lat, lon: p.lon, ts: p.ts || nowIso }));

      const existingTrack = b.trackId ? (alert.tracks || []).find((t) => t.id === b.trackId) : null;
      let finalPoints = points;
      let roadSource = 'direct_gps';

      if (existingTrack && existingTrack.points.length >= 1 && b.snapToRoads) {
        const anchor = existingTrack.points[existingTrack.points.length - 1];
        const snapped = await snapTrackToRealRoads([anchor, ...points], b.profile);
        finalPoints = snapped.snappedPoints.slice(1);
        if (finalPoints.length === 0) finalPoints = points;
        roadSource = snapped.source;
      } else if (!existingTrack && points.length >= 2 && b.snapToRoads) {
        const snapped = await snapTrackToRealRoads(points, b.profile);
        finalPoints = snapped.snappedPoints;
        roadSource = snapped.source;
      }

      const palette = ['#22d3ee', '#a3e635', '#f472b6', '#facc15', '#38bdf8'];
      const result = await repo.upsertTrack(
        alert.id,
        {
          trackId: existingTrack ? existingTrack.id : null,
          points: finalPoints,
          roadSource,
          newTrack: {
            id: b.trackId || `TRK-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
            teamName: b.teamName || `فريق بحث #${(alert.tracks || []).length + 1}`,
            color: b.color || palette[(alert.tracks || []).length % palette.length],
            mode: b.mode || (b.profile === 'driving' ? 'vehicle' : 'foot'),
            terrain: b.terrain || 'urban',
            gpsAccuracyM: b.gpsAccuracyM ?? 10,
            points: finalPoints,
            roadSource,
            createdAt: nowIso
          }
        },
        auditContext(req)
      );
      await broadcastEvent('alert_updated', { alert: result.alert });
      res.status(201).json(result);
    }
  );

  app.delete(
    '/api/alerts/:id/tracks',
    requirePermission('tracks:manage', { requireMfa: true }),
    requirePreapprovedWorkstation,
    async (req, res) => {
      const updated = await repo.clearAlertTracks(req.params.id, auditContext(req));
      if (!updated) return res.status(404).json({ error: 'الإنذار غير موجود' });
      await broadcastEvent('alert_updated', { alert: updated });
      res.json({ alert: updated });
    }
  );

  // ---- Volunteers & Volunteer Participation Request / Approval Workflow ----
  app.get('/api/volunteers', async (req, res) => {
    const privileged = isPrivilegedPiiUser(req.user?.role);
    const list = await repo.listVolunteers();
    if (config.enforceAuth && privileged) {
      await repo.recordAudit({
        ...auditContext(req),
        action: 'SENSITIVE_DATA_READ',
        entityType: 'volunteers',
        entityId: 'list',
        details: { count: list.length }
      }).catch(() => {});
    }
    res.json({ volunteers: list.map((v) => sanitizeVolunteerForRole(v, privileged)) });
  });

  app.post('/api/volunteers', validateWith(createVolunteerSchema), async (req, res) => {
    const b = req.validated.body;
    const id = `VOL-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const deviceId = `vol-${id.toLowerCase()}`;
    const nowIso = new Date().toISOString();
    const wilaya = findNearestWilaya(b.lat, b.lon).code;
    const volunteer = {
      id,
      deviceId,
      name: b.name,
      contact: b.contact,
      role: b.role,
      areaLabel: b.areaLabel || 'منطقة غير محددة',
      lat: b.lat,
      lon: b.lon,
      gpsSource: b.gpsSource,
      lastLocationAt: nowIso,
      active: true,
      consentAccepted: true,
      createdAt: nowIso
    };
    const device = {
      id: deviceId,
      label: `متطوع: ${b.name} (${volunteer.areaLabel})`,
      contact: b.contact,
      lat: b.lat,
      lon: b.lon,
      homeWilaya: wilaya,
      gpsSource: b.gpsSource,
      lastLocationAt: nowIso,
      kind: 'volunteer',
      role: b.role,
      armed: true
    };
    const result = await repo.createVolunteer(volunteer, device, auditContext(req));

    // Issue a scoped volunteer JWT so the participant can respond to participation requests & report sightings
    const volunteerToken = signAccessToken(
      { id: volunteer.id, email: `${id.toLowerCase()}@volunteer.local`, fullName: volunteer.name, role: 'volunteer' },
      config,
      { mfaVerified: true }
    );
    await broadcastEvent('volunteers_updated', { volunteers: result.volunteers });
    await broadcastEvent('devices_updated', { devices: result.devices });
    res.status(201).json({ volunteer: result.volunteer, volunteerToken });
  });

  app.patch('/api/volunteers/:id', validateWith(patchVolunteerSchema), async (req, res) => {
    const result = await repo.updateVolunteer(req.params.id, req.validated.body, auditContext(req));
    if (!result) return res.status(404).json({ error: 'المتطوع غير موجود' });
    await broadcastEvent('volunteers_updated', { volunteers: result.volunteers });
    await broadcastEvent('devices_updated', { devices: result.devices });
    res.json({ volunteer: result.volunteer });
  });

  app.delete('/api/volunteers/:id', async (req, res) => {
    const result = await repo.deleteVolunteer(req.params.id, auditContext(req));
    if (!result) return res.status(404).json({ error: 'المتطوع غير موجود' });
    await broadcastEvent('volunteers_updated', { volunteers: result.volunteers });
    await broadcastEvent('devices_updated', { devices: result.devices });
    res.json({ removedId: result.removedId });
  });

  app.get('/api/volunteer-requests', async (req, res) => {
    const requests = await repo.listVolunteerRequests({
      alertId: req.query.alertId ? String(req.query.alertId) : undefined,
      volunteerId: req.query.volunteerId ? String(req.query.volunteerId) : undefined
    });
    res.json({ requests });
  });

  app.get('/api/alerts/:id/volunteer-requests', async (req, res) => {
    const requests = await repo.listVolunteerRequests({ alertId: req.params.id });
    res.json({ requests });
  });

  // Authority operator requests a volunteer's participation (requires volunteer's approval!)
  app.post(
    '/api/alerts/:id/volunteer-requests',
    requirePermission('volunteers:request', { requireMfa: true }),
    requirePreapprovedWorkstation,
    validateWith(createVolunteerRequestSchema),
    async (req, res) => {
      const b = req.validated.body;
      const requestRec = await repo.requestVolunteerParticipation(
        {
          alertId: req.params.id,
          volunteerId: b.volunteerId,
          requestedBy: req.user?.id,
          workstationId: req.workstation?.id || req.user?.workstationId,
          sectorCode: b.sectorCode,
          message: b.message
        },
        auditContext(req)
      );
      if (!requestRec) return res.status(404).json({ error: 'الإنذار أو المتطوع غير موجود' });
      await broadcastEvent('volunteer_request_created', { request: requestRec });
      res.status(201).json({ request: requestRec });
    }
  );

  // Volunteer approves or declines participation request
  app.post(
    '/api/volunteer-requests/:requestId/respond',
    requirePermission('volunteers:respond'),
    validateWith(respondVolunteerRequestSchema),
    async (req, res) => {
      const updated = await repo.respondToVolunteerRequest(
        req.params.requestId,
        req.validated.body,
        auditContext(req)
      );
      if (!updated) return res.status(404).json({ error: 'طلب المشاركة غير موجود' });
      await broadcastEvent('volunteer_request_updated', { request: updated });
      res.json({ request: updated });
    }
  );

  // ---- Devices ----
  app.get('/api/devices', async (req, res) => {
    const privileged = isPrivilegedPiiUser(req.user?.role);
    const list = await repo.listDevices();
    if (config.enforceAuth && privileged) {
      await repo.recordAudit({
        ...auditContext(req),
        action: 'SENSITIVE_DATA_READ',
        entityType: 'devices',
        entityId: 'list',
        details: { count: list.length }
      }).catch(() => {});
    }
    res.json({ devices: list.map((d) => sanitizeDeviceForRole(d, privileged)) });
  });

  app.post('/api/devices/location', deviceRateLimit, validateWith(deviceLocationSchema), async (req, res) => {
    const b = req.validated.body;
    const result = await repo.upsertDeviceLocation(b);
    const activeAlerts = (await repo.listAlerts({ includeNonActive: false })).filter(
      (a) => a.status === 'ACTIVE' || a.status === 'UPDATED'
    );
    const matchedAlerts = activeAlerts
      .map((alert) => {
        const geo = evaluateGeofence({ lat: b.lat, lon: b.lon }, alert);
        return geo.inside ? { alert, distanceKm: geo.distanceKm } : null;
      })
      .filter(Boolean);

    if (result.linkedVol) {
      await broadcastEvent('volunteers_updated', { volunteers: result.volunteers });
    }
    await broadcastEvent('devices_updated', { devices: result.devices });
    res.json({ device: result.device, matchedAlerts });
  });

  // Static pages
  const PUBLIC_DIR = path.join(__dirname, '..', 'public');
  app.get(['/', '/phone', '/volunteer', '/poster'], (req, res) => {
    const map = {
      '/': 'index.html',
      '/phone': 'phone.html',
      '/volunteer': 'volunteer.html',
      '/poster': 'poster.html'
    };
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, map[req.path]));
  });
  app.use(express.static(PUBLIC_DIR, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-store') }));

  // Error handler
  app.use((err, req, res, _next) => {
    if (err && err.message === 'CORS_ORIGIN_NOT_ALLOWED') {
      return res.status(403).json({ error: 'Origin not allowed by CORS policy' });
    }
    req.log?.error({ err }, 'Unhandled error');
    return res.status(err.statusCode || 500).json({ error: err.message || 'Internal Server Error' });
  });

  return {
    app,
    config,
    logger,
    repo,
    redis,
    deliveryCoordinator,
    enrichmentSystem,
    async close() {
      deliveryCoordinator.close();
      await enrichmentSystem.close().catch(() => {});
      await redis.close().catch(() => {});
      if (config.storageDriver === 'postgres') {
        await closePool().catch(() => {});
      }
    }
  };
}

module.exports = { createApp };
