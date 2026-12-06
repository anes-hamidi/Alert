/**
 * Authentication, RBAC, TOTP MFA verification, and Preapproved Workstation verification.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ROLES = [
  'admin',
  'authority_operator',
  'authority_approver',
  'family_reporter',
  'volunteer',
  'public'
];

const PRIVILEGED_MFA_ROLES = new Set(['authority_operator', 'authority_approver', 'admin']);

const ROLE_PERMISSIONS = {
  admin: new Set(['*']),
  authority_operator: new Set([
    'alerts:read',
    'alerts:create',
    'alerts:submit',
    'alerts:update',
    'alerts:repartition',
    'sectors:manage',
    'exits:manage',
    'tracks:create',
    'tracks:manage',
    'sightings:review',
    'volunteers:read',
    'volunteers:request',
    'workstations:read',
    'devices:read',
    'cap:read'
  ]),
  authority_approver: new Set([
    'alerts:read',
    'alerts:approve',
    'alerts:resolve',
    'workstations:read',
    'audit:read',
    'volunteers:read',
    'cap:read'
  ]),
  family_reporter: new Set(['alerts:read', 'alerts:create_draft']),
  volunteer: new Set([
    'alerts:read_active',
    'sightings:create',
    'volunteers:respond',
    'tracks:create',
    'devices:location'
  ]),
  public: new Set(['alerts:read_active', 'sightings:create', 'devices:location'])
};

function hasPermission(role, permission) {
  const perms = ROLE_PERMISSIONS[role];
  if (!perms) return false;
  return perms.has('*') || perms.has(permission);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const target = Buffer.from(hex, 'hex');
  if (derived.length !== target.length) return false;
  return crypto.timingSafeEqual(derived, target);
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function signAccessToken(user, config, { mfaVerified = false, workstationId = null } = {}) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      mfaVerified: Boolean(mfaVerified),
      workstationId: workstationId || user.workstationId || null
    },
    config.jwtAccessSecret,
    { expiresIn: config.jwtAccessTtlSec }
  );
}

function verifyAccessToken(token, config) {
  return jwt.verify(token, config.jwtAccessSecret);
}

function createRefreshTokenPair() {
  const raw = crypto.randomBytes(40).toString('hex');
  return {
    raw,
    hash: hashToken(raw)
  };
}

function hashWorkstationSecret(secret, signingSecret) {
  return crypto.createHmac('sha256', String(signingSecret)).update(String(secret)).digest('hex');
}

function verifyWorkstationSecret(secret, expectedHash, signingSecret) {
  if (!secret || !expectedHash) return false;
  const actual = Buffer.from(hashWorkstationSecret(secret, signingSecret), 'hex');
  const target = Buffer.from(String(expectedHash), 'hex');
  if (actual.length !== target.length) return false;
  return crypto.timingSafeEqual(actual, target);
}

function extractClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function ipMatchesAllowlist(ip, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  const normalized = String(ip || '').replace(/^::ffff:/, '');
  return allowlist.some((allowed) => {
    const clean = String(allowed).replace(/^::ffff:/, '').trim();
    return clean === '*' || clean === normalized;
  });
}

function createAuthMiddleware({ config, repo }) {
  async function attachOptionalAuth(req, _res, next) {
    try {
      const authHdr = req.headers.authorization || '';
      const cookieToken = req.headers.cookie
        ?.split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith('nidaa_token='))
        ?.slice('nidaa_token='.length);
      const token = authHdr.startsWith('Bearer ')
        ? authHdr.slice(7).trim()
        : req.query?.token || cookieToken || null;

      if (token) {
        const claims = verifyAccessToken(token, config);
        req.user = {
          id: claims.sub,
          email: claims.email,
          fullName: claims.fullName,
          role: claims.role,
          mfaVerified: Boolean(claims.mfaVerified),
          workstationId: claims.workstationId || null
        };
      } else {
        req.user = null;
      }

      // Check Workstation headers if supplied
      const wsId = req.headers['x-workstation-id'];
      const wsSecret = req.headers['x-workstation-secret'];
      if (wsId && wsSecret) {
        const ws = await repo.getWorkstationById(String(wsId));
        if (
          ws &&
          ws.isActive &&
          ws.isPreapproved &&
          verifyWorkstationSecret(String(wsSecret), ws.secretHash, config.workstationSigningSecret) &&
          ipMatchesAllowlist(extractClientIp(req), ws.ipAllowlist)
        ) {
          req.workstation = ws;
        }
      }
      next();
    } catch {
      req.user = null;
      next();
    }
  }

  function requireAuth(req, res, next) {
    if (!config.enforceAuth) {
      if (!req.user) {
        req.user = {
          id: 'dev-bypass',
          email: 'dev@local',
          fullName: 'Dev Operator',
          role: 'admin',
          mfaVerified: true,
          workstationId: 'WS-ALGIERS-HQ'
        };
      }
      return next();
    }
    if (!req.user) {
      return res.status(401).json({ error: 'مصادقة مطلوبة (JWT Token مفقود أو منتهي)' });
    }
    return next();
  }

  function requirePermission(permission, { requireMfa = false } = {}) {
    return (req, res, next) => {
      if (!config.enforceAuth) return next();
      if (!req.user) {
        return res.status(401).json({ error: 'مصادقة مطلوبة للوصول إلى هذا المورد' });
      }
      if (!hasPermission(req.user.role, permission)) {
        return res.status(403).json({
          error: 'صلاحيات غير كافية لتنفيذ هذا الإجراء',
          requiredPermission: permission,
          role: req.user.role
        });
      }
      if (requireMfa && PRIVILEGED_MFA_ROLES.has(req.user.role) && !req.user.mfaVerified) {
        return res.status(403).json({
          error: 'يلزم التحقق الثنائي (TOTP MFA) لتنفيذ إجراءات العمليات أو الاعتماد',
          mfaRequired: true
        });
      }
      return next();
    };
  }

  async function requirePreapprovedWorkstation(req, res, next) {
    if (!config.enforceAuth || !config.requirePreapprovedWorkstation) return next();
    if (req.workstation && req.workstation.isPreapproved && req.workstation.isActive) {
      return next();
    }
    // Also allow if the authenticated user's session is bound to an active preapproved workstation
    const boundWsId = req.user?.workstationId;
    if (boundWsId) {
      const ws = await repo.getWorkstationById(boundWsId);
      if (ws && ws.isPreapproved && ws.isActive && ipMatchesAllowlist(extractClientIp(req), ws.ipAllowlist)) {
        req.workstation = ws;
        return next();
      }
    }
    return res.status(403).json({
      error: 'يجب تنفيذ هذا الإجراء من محطة عمل معتمدة مسبقاً (Preapproved Workstation Required)',
      code: 'WORKSTATION_NOT_PREAPPROVED'
    });
  }

  return {
    attachOptionalAuth,
    requireAuth,
    requirePermission,
    requirePreapprovedWorkstation
  };
}

module.exports = {
  ROLES,
  PRIVILEGED_MFA_ROLES,
  ROLE_PERMISSIONS,
  hasPermission,
  hashPassword,
  verifyPassword,
  hashToken,
  signAccessToken,
  verifyAccessToken,
  createRefreshTokenPair,
  hashWorkstationSecret,
  verifyWorkstationSecret,
  extractClientIp,
  ipMatchesAllowlist,
  createAuthMiddleware
};
