/**
 * Sighting Quality, Spatial-Temporal Clustering, Sanitization, Trust Weighting & Anti-Abuse Hooks.
 */

const crypto = require('crypto');
const { haversineDistanceKm, evaluateGeofence } = require('./geofence');

const TRUST_SCORES = {
  verified_responder: 0.92,
  registered_volunteer: 0.72,
  citizen: 0.45
};

function sanitizeSightingText(raw) {
  return String(raw ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function resolveTrustLevel({ userRole, isRegisteredVolunteer }) {
  if (userRole === 'admin' || userRole === 'authority_operator' || userRole === 'authority_approver') {
    return 'verified_responder';
  }
  if (userRole === 'volunteer' || isRegisteredVolunteer) {
    return 'registered_volunteer';
  }
  return 'citizen';
}

function verifyAntiAbuse({ captchaToken, deviceAttestation, requireCaptcha = false, requireAttestation = false }) {
  if (requireCaptcha && (!captchaToken || String(captchaToken).length < 8)) {
    const err = new Error('التحقق الأمني (CAPTCHA) مطلوب لهذا البلاغ');
    err.statusCode = 403;
    err.code = 'CAPTCHA_REQUIRED';
    throw err;
  }
  if (requireAttestation && (!deviceAttestation || String(deviceAttestation).length < 12)) {
    const err = new Error('شهادة موثوقية الجهاز مطلوبة');
    err.statusCode = 403;
    err.code = 'ATTESTATION_REQUIRED';
    throw err;
  }
  return true;
}

function processIncomingSighting({
  alert,
  lat,
  lon,
  notes,
  deviceId = 'citizen-app',
  reporterPhone = '',
  photoDataUrl = '',
  userRole = 'public',
  isRegisteredVolunteer = false,
  existingSightings = [],
  antiAbuseOptions = {}
}) {
  verifyAntiAbuse(antiAbuseOptions);

  const cleanNotes = sanitizeSightingText(notes) || 'مشاهدة محتملة للطفل';
  const trustLevel = resolveTrustLevel({ userRole, isRegisteredVolunteer });
  const baseTrust = TRUST_SCORES[trustLevel];
  const geo = evaluateGeofence({ lat, lon }, alert);

  // Spatial-temporal clustering (within 150m & 15 minutes)
  const nowMs = Date.now();
  const clusterWindowMs = 15 * 60 * 1000;
  let matchedCluster = null;
  for (const prev of existingSightings) {
    const prevMs = prev.createdAt ? new Date(prev.createdAt).getTime() : 0;
    if (nowMs - prevMs > clusterWindowMs) continue;
    const dKm = haversineDistanceKm(lat, lon, Number(prev.lat), Number(prev.lon));
    if (dKm <= 0.15) {
      matchedCluster = prev;
      break;
    }
  }

  const clusterId = matchedCluster
    ? matchedCluster.clusterId || matchedCluster.id
    : `CLU-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const corroborations = matchedCluster
    ? existingSightings.filter((s) => (s.clusterId || s.id) === clusterId).length + 1
    : 1;

  let confidence = baseTrust;
  if (geo.inside) confidence += 0.1;
  else confidence -= 0.18;
  if (cleanNotes.length >= 20) confidence += 0.05;
  if (photoDataUrl) confidence += 0.08;
  if (corroborations > 1) confidence += Math.min(0.15, (corroborations - 1) * 0.07);
  confidence = Math.max(0.05, Math.min(0.99, Math.round(confidence * 100) / 100));

  return {
    id: `SIGHT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    clusterId,
    isDuplicateInCluster: Boolean(matchedCluster),
    corroborationCount: corroborations,
    reporterDeviceId: deviceId,
    reporterPhone: sanitizeSightingText(reporterPhone).slice(0, 32),
    reporterTrustLevel: trustLevel,
    confidenceScore: confidence,
    notes: cleanNotes,
    lat: Number(lat),
    lon: Number(lon),
    distanceFromCenterKm: geo.distanceKm,
    insideGeofence: geo.inside,
    status: 'new',
    createdAt: new Date(nowMs).toISOString()
  };
}

module.exports = {
  sanitizeSightingText,
  resolveTrustLevel,
  verifyAntiAbuse,
  processIncomingSighting
};
