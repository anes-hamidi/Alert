/**
 * Radius Policy Module
 * Computes evidence-based initial search radius by child age, elapsed time, and transport mode,
 * and enforces a documented server hard cap aligned with the operations UI.
 *
 * Reasoning for hard cap (50 km) & default UI slider max (25 km):
 * - On foot, children aged 0-5 rarely exceed ~1-2 km/h; 6-12 ~3-4 km/h; 13-17 ~4.5-5.5 km/h.
 * - Initial alerts typically occur within 0-120 minutes, putting walking radii in the 1.5-12 km range.
 * - Urban/inter-city bicycle or suspected vehicle abduction expands initial operational perimeter to 15-25 km
 *   (default UI max) and up to a hard cap of 50 km before wilaya-wide escalation is required, avoiding
 *   nationwide alert fatigue and preserving Cell Broadcast / geofence specificity.
 */

const BASE_MIN_KM_BY_AGE = [
  { maxAge: 5, baseKm: 1.5, footSpeedKmH: 1.5, label: 'طفل صغير (0-5 سنوات)' },
  { maxAge: 12, baseKm: 2.5, footSpeedKmH: 3.2, label: 'طفل (6-12 سنة)' },
  { maxAge: 18, baseKm: 3.5, footSpeedKmH: 4.8, label: 'يافع (13-18 سنة)' }
];

const TRANSPORT_MULTIPLIER = {
  foot: { factor: 1.0, extraKm: 0, label: 'سيراً على الأقدام' },
  bicycle: { factor: 1.8, extraKm: 2.0, label: 'دراجة / سكوتر' },
  vehicle: { factor: 3.2, extraKm: 8.0, label: 'اشتباه بمركبة' },
  unknown: { factor: 1.4, extraKm: 1.5, label: 'غير محدد' }
};

function computeRadiusPolicy({
  age,
  minutesElapsed = 30,
  transportMode = 'unknown',
  minKm = 0.5,
  uiDefaultMaxKm = 25,
  hardCapKm = 50
}) {
  const numAge = Math.max(0, Math.min(18, Number(age) || 7));
  const elapsedMin = Math.max(0, Math.min(24 * 60, Number(minutesElapsed) || 0));
  const elapsedHours = elapsedMin / 60;

  const ageTier = BASE_MIN_KM_BY_AGE.find((t) => numAge <= t.maxAge) || BASE_MIN_KM_BY_AGE[2];
  const modeKey = TRANSPORT_MULTIPLIER[transportMode] ? transportMode : 'unknown';
  const mode = TRANSPORT_MULTIPLIER[modeKey];

  const walkingReach = ageTier.baseKm + ageTier.footSpeedKmH * Math.min(elapsedHours, 4);
  const rawRecommended = walkingReach * mode.factor + mode.extraKm;

  // Round to nearest 0.5 km and clamp cleanly
  const rounded = Math.round(rawRecommended * 2) / 2;
  const clampedRecommended = Math.max(minKm, Math.min(hardCapKm, rounded));

  return {
    recommendedRadiusKm: clampedRecommended,
    minKm,
    uiDefaultMaxKm,
    hardCapKm,
    ageBracket: ageTier.label,
    transportMode: modeKey,
    transportLabel: mode.label,
    minutesElapsed: elapsedMin,
    exceedsUiDefaultMax: clampedRecommended > uiDefaultMaxKm
  };
}

function validateRequestedRadiusKm(radiusKm, { minKm = 0.5, hardCapKm = 50 } = {}) {
  const r = Number(radiusKm);
  if (!Number.isFinite(r)) {
    return { valid: false, reason: 'نطاق البحث يجب أن يكون رقماً صالحاً' };
  }
  if (r < minKm) {
    return { valid: false, reason: `الحد الأدنى لنطاق البحث هو ${minKm} كم` };
  }
  if (r > hardCapKm) {
    return {
      valid: false,
      reason: `يتجاوز النطاق الحد الأقصى الصارم للنظام (${hardCapKm} كم)؛ يلزم توسيع على مستوى الولاية`
    };
  }
  return { valid: true, radiusKm: Math.round(r * 100) / 100 };
}

module.exports = {
  computeRadiusPolicy,
  validateRequestedRadiusKm,
  TRANSPORT_MULTIPLIER
};
