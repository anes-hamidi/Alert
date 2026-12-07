/**
 * Zod input validation schemas for every HTTP endpoint.
 */

const { z } = require('zod');

function sanitizePlainText(raw) {
  if (raw == null) return raw;
  return String(raw)
    .replace(/<[^>]*>?/g, '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

function cleanText(minLen, maxLen, message) {
  let schema = z.string().trim().max(maxLen).transform(sanitizePlainText);
  if (minLen > 0) {
    schema = schema.refine((v) => v.length >= minLen, {
      message: message || `Minimum ${minLen} character(s) required`
    });
  }
  return schema;
}

const latSchema = z.coerce.number().min(-90).max(90);
const lonSchema = z.coerce.number().min(-180).max(180);

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(6).max(200),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
  workstationId: z.string().trim().min(2).max(64).optional()
});

const refreshSchema = z.object({
  refreshToken: z.string().min(20).max(500)
});

const totpVerifySchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/)
});

const createUserSchema = z.object({
  email: z.string().trim().email(),
  fullName: cleanText(2, 120),
  phone: cleanText(0, 30).optional(),
  password: z.string().min(8).max(200),
  role: z.enum(['admin', 'authority_operator', 'authority_approver', 'family_reporter', 'volunteer', 'public']),
  workstationId: z.string().trim().max(64).optional(),
  homeWilaya: z.string().trim().regex(/^\d{2}$/).optional()
});

const registerWorkstationSchema = z.object({
  id: z.string().trim().min(3).max(64),
  code: z.string().trim().min(2).max(64).optional(),
  name: cleanText(2, 140),
  wilayaCode: z.string().trim().regex(/^\d{2}$/),
  ipAllowlist: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  secret: z.string().min(12).max(200),
  isPreapproved: z.boolean().optional()
});

const approveWorkstationSchema = z.object({
  isPreapproved: z.boolean().optional(),
  isActive: z.boolean().optional()
});

const createAlertSchema = z.object({
  childName: cleanText(1, 120, 'اسم الطفل مطلوب'),
  age: z.coerce.number().int().min(0).max(18),
  gender: z.enum(['male', 'female']).optional().default('male'),
  description: cleanText(0, 1000).optional(),
  clothing: cleanText(0, 300).optional(),
  areaName: cleanText(0, 240).optional(),
  lastSeenTime: cleanText(0, 64).optional(),
  contactPhone: cleanText(2, 40, 'رقم الطوارئ / التواصل مطلوب'),
  urgency: z.enum(['CRITICAL', 'HIGH']).optional().default('CRITICAL'),
  isDrill: z.boolean().optional().default(false),
  lat: latSchema,
  lon: lonSchema,
  radiusKm: z.coerce.number().min(0.2).max(200),
  minutesElapsed: z.coerce.number().min(0).max(1440).optional(),
  transportMode: z.enum(['foot', 'bicycle', 'vehicle', 'unknown']).optional(),
  lastSeenBearingDeg: z.coerce.number().min(0).max(360).optional(),
  sectorClearThreshold: z.coerce.number().min(0.1).max(1).optional(),
  photoDataUrl: z.string().max(600000).optional()
});

const resolveAlertSchema = z.object({
  resolutionType: z.enum(['FOUND_SAFE', 'CANCELLED', 'EXPIRED'])
});

const patchAlertSchema = z.object({
  lat: latSchema.optional(),
  lon: lonSchema.optional(),
  radiusKm: z.coerce.number().min(0.2).max(200).optional(),
  areaName: cleanText(1, 240).optional(),
  clothing: cleanText(1, 300).optional(),
  description: cleanText(0, 1000).optional(),
  contactPhone: cleanText(2, 40).optional(),
  urgency: z.enum(['CRITICAL', 'HIGH']).optional(),
  status: z.enum(['FOUND_SAFE', 'CANCELLED', 'EXPIRED']).optional()
});

const radiusPolicyQuerySchema = z.object({
  age: z.coerce.number().min(0).max(18).default(7),
  minutesElapsed: z.coerce.number().min(0).max(1440).default(30),
  transportMode: z.enum(['foot', 'bicycle', 'vehicle', 'unknown']).default('unknown')
});

const urbanPreviewQuerySchema = z.object({
  lat: latSchema,
  lon: lonSchema,
  radiusKm: z.coerce.number().min(0.5).max(50).default(5),
  age: z.coerce.number().min(0).max(18).default(7),
  minutesElapsed: z.coerce.number().min(0).max(1440).default(30),
  transportMode: z.enum(['foot', 'bicycle', 'vehicle']).default('foot')
});

const createSightingSchema = z.object({
  deviceId: z.string().trim().max(80).optional(),
  reporterPhone: cleanText(0, 40).optional(),
  notes: cleanText(1, 500).optional(),
  lat: latSchema,
  lon: lonSchema,
  photoDataUrl: z.string().max(600000).optional(),
  captchaToken: z.string().max(500).optional(),
  deviceAttestation: z.string().max(500).optional()
});

const patchSightingSchema = z.object({
  status: z.enum(['new', 'verified', 'dismissed'])
});

const createTrackSchema = z.object({
  trackId: z.string().trim().max(64).optional(),
  teamName: cleanText(0, 100).optional(),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  profile: z.enum(['foot', 'driving']).optional().default('foot'),
  mode: z.enum(['foot', 'vehicle', 'drone']).optional(),
  terrain: z.enum(['urban', 'roads', 'open', 'rough']).optional(),
  gpsAccuracyM: z.coerce.number().min(1).max(500).optional(),
  snapToRoads: z.boolean().optional().default(true),
  points: z.array(z.object({
    lat: latSchema,
    lon: lonSchema,
    ts: z.string().optional()
  })).min(1).max(500)
});

const patchSectorSchema = z.object({
  cleared: z.boolean().optional(),
  terrain: z.enum(['urban', 'roads', 'open', 'rough']).optional()
});

const patchExitSchema = z.object({
  secured: z.boolean()
});

const createVolunteerSchema = z.object({
  name: cleanText(1, 120, 'اسم المتطوع مطلوب'),
  contact: cleanText(3, 40, 'رقم الهاتف مطلوب'),
  areaLabel: cleanText(0, 160).optional(),
  role: z.enum(['resident', 'search_volunteer', 'partner_org']).optional().default('resident'),
  lat: latSchema,
  lon: lonSchema,
  gpsSource: z.enum(['live_gps', 'manual']).optional().default('manual'),
  consentAccepted: z.literal(true, {
    errorMap: () => ({ message: 'يجب الموافقة على شروط الاشتراك وتلقي التنبيهات' })
  })
});

const patchVolunteerSchema = z.object({
  active: z.boolean().optional(),
  lat: latSchema.optional(),
  lon: lonSchema.optional(),
  gpsSource: z.enum(['live_gps', 'manual']).optional(),
  areaLabel: cleanText(0, 160).optional()
});

const createVolunteerRequestSchema = z.object({
  volunteerId: z.string().trim().min(2).max(64),
  sectorCode: cleanText(0, 32).optional(),
  message: cleanText(0, 400).optional()
});

const respondVolunteerRequestSchema = z.object({
  status: z.enum(['approved', 'declined']),
  responseNote: cleanText(0, 300).optional()
});

const deviceLocationSchema = z.object({
  deviceId: z.string().trim().min(1).max(80),
  lat: latSchema,
  lon: lonSchema,
  gpsSource: z.enum(['live_gps', 'manual']).optional(),
  label: cleanText(0, 140).optional()
});

function validateWith(schema, source = 'body') {
  return (req, res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || source}: ${i.message}`);
      return res.status(400).json({ error: issues.join('، '), details: issues });
    }
    req.validated = req.validated || {};
    req.validated[source] = parsed.data;
    return next();
  };
}

module.exports = {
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
};
