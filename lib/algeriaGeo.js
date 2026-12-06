/**
 * Algeria-only Geographic Bounds, Real Boundary Polygon (Natural Earth), & 58 Wilayas Reference Dataset.
 */

const fs = require('fs');
const path = require('path');
const turf = require('@turf/turf');

const BOUNDARY_PATH = path.join(__dirname, '..', 'data', 'algeria-boundary.geojson');
const ALGERIA_BOUNDARY_FC = JSON.parse(fs.readFileSync(BOUNDARY_PATH, 'utf8'));
const ALGERIA_BOUNDARY_FEATURE = ALGERIA_BOUNDARY_FC.features[0];

const ALGERIA_BOUNDS = {
  minLat: 18.96,
  maxLat: 37.14,
  minLon: -8.68,
  maxLon: 12.02
};

// All 58 Wilayas of Algeria (Code, Arabic Name, Center Lat, Center Lon)
const ALGERIA_WILAYAS = [
  { code: '01', name: 'أدرار', lat: 27.8742, lon: -0.2939 },
  { code: '02', name: 'الشلف', lat: 36.1653, lon: 1.3345 },
  { code: '03', name: 'الأغواط', lat: 33.8, lon: 2.8651 },
  { code: '04', name: 'أم البواقي', lat: 35.8754, lon: 7.1135 },
  { code: '05', name: 'باتنة', lat: 35.5559, lon: 6.1741 },
  { code: '06', name: 'بجاية', lat: 36.7515, lon: 5.0556 },
  { code: '07', name: 'بسكرة', lat: 34.8504, lon: 5.728 },
  { code: '08', name: 'بشار', lat: 31.6182, lon: -2.2156 },
  { code: '09', name: 'البليدة', lat: 36.4702, lon: 2.8288 },
  { code: '10', name: 'البويرة', lat: 36.3749, lon: 3.902 },
  { code: '11', name: 'تمنراست', lat: 22.785, lon: 5.5228 },
  { code: '12', name: 'تبسة', lat: 35.4042, lon: 8.1242 },
  { code: '13', name: 'تلمسان', lat: 34.8783, lon: -1.315 },
  { code: '14', name: 'تيارت', lat: 35.371, lon: 1.317 },
  { code: '15', name: 'تيزي وزو', lat: 36.7169, lon: 4.0497 },
  { code: '16', name: 'الجزائر العاصمة', lat: 36.7538, lon: 3.0588 },
  { code: '17', name: 'الجلفة', lat: 34.6728, lon: 3.263 },
  { code: '18', name: 'جيجل', lat: 36.8206, lon: 5.7667 },
  { code: '19', name: 'سطيف', lat: 36.1911, lon: 5.4137 },
  { code: '20', name: 'سعيدة', lat: 34.8303, lon: 0.1517 },
  { code: '21', name: 'سكيكدة', lat: 36.8762, lon: 6.9092 },
  { code: '22', name: 'سيدي بلعباس', lat: 35.1899, lon: -0.6308 },
  { code: '23', name: 'عنابة', lat: 36.9, lon: 7.7667 },
  { code: '24', name: 'قالمة', lat: 36.4621, lon: 7.4261 },
  { code: '25', name: 'قسنطينة', lat: 36.365, lon: 6.6147 },
  { code: '26', name: 'المدية', lat: 36.2642, lon: 2.7539 },
  { code: '27', name: 'مستغانم', lat: 35.9312, lon: 0.0892 },
  { code: '28', name: 'المسيلة', lat: 35.7058, lon: 4.5419 },
  { code: '29', name: 'معسكر', lat: 35.3966, lon: 0.1403 },
  { code: '30', name: 'ورقلة', lat: 31.9493, lon: 5.325 },
  { code: '31', name: 'وهران', lat: 35.6971, lon: -0.6308 },
  { code: '32', name: 'البيض', lat: 33.6832, lon: 1.0193 },
  { code: '33', name: 'إليزي', lat: 26.4833, lon: 8.4667 },
  { code: '34', name: 'برج بوعريريج', lat: 36.0732, lon: 4.7611 },
  { code: '35', name: 'بومرداس', lat: 36.7594, lon: 3.4718 },
  { code: '36', name: 'الطارف', lat: 36.7672, lon: 8.3138 },
  { code: '37', name: 'تندوف', lat: 27.6711, lon: -8.1474 },
  { code: '38', name: 'تيسمسيلت', lat: 35.6072, lon: 1.8108 },
  { code: '39', name: 'الوادي', lat: 33.3561, lon: 6.8632 },
  { code: '40', name: 'خنشلة', lat: 35.4358, lon: 7.1433 },
  { code: '41', name: 'سوق أهراس', lat: 36.2864, lon: 7.9511 },
  { code: '42', name: 'تيبازة', lat: 36.5897, lon: 2.4475 },
  { code: '43', name: 'ميلة', lat: 36.4503, lon: 6.2644 },
  { code: '44', name: 'عين الدفلى', lat: 36.264, lon: 1.9679 },
  { code: '45', name: 'النعامة', lat: 33.2667, lon: -0.3167 },
  { code: '46', name: 'عين تموشنت', lat: 35.2975, lon: -1.1404 },
  { code: '47', name: 'غرداية', lat: 32.4909, lon: 3.6735 },
  { code: '48', name: 'غليزان', lat: 35.7373, lon: 0.556 },
  { code: '49', name: 'تيميمون', lat: 29.2639, lon: 0.231 },
  { code: '50', name: 'برج باجي مختار', lat: 21.3278, lon: 0.9547 },
  { code: '51', name: 'أولاد جلال', lat: 34.4333, lon: 5.0667 },
  { code: '52', name: 'بني عباس', lat: 30.1333, lon: -2.1667 },
  { code: '53', name: 'عين صالح', lat: 27.1935, lon: 2.4607 },
  { code: '54', name: 'عين قزام', lat: 19.5722, lon: 5.7722 },
  { code: '55', name: 'تقرت', lat: 33.1063, lon: 6.058 },
  { code: '56', name: 'جانت', lat: 24.5542, lon: 9.484 },
  { code: '57', name: 'المغير', lat: 33.95, lon: 5.9167 },
  { code: '58', name: 'المنيعة', lat: 30.5792, lon: 2.8792 }
];

function isInsideAlgeria(lat, lon) {
  const lt = Number(lat);
  const ln = Number(lon);
  if (!Number.isFinite(lt) || !Number.isFinite(ln)) return false;
  if (
    lt < ALGERIA_BOUNDS.minLat ||
    lt > ALGERIA_BOUNDS.maxLat ||
    ln < ALGERIA_BOUNDS.minLon ||
    ln > ALGERIA_BOUNDS.maxLon
  ) {
    return false;
  }
  return turf.booleanPointInPolygon(turf.point([ln, lt]), ALGERIA_BOUNDARY_FEATURE);
}

function findNearestWilaya(lat, lon) {
  let best = ALGERIA_WILAYAS[15]; // 16 - Alger default
  let bestDistSq = Infinity;
  for (const w of ALGERIA_WILAYAS) {
    const dLat = w.lat - lat;
    const dLon = (w.lon - lon) * Math.cos((lat * Math.PI) / 180);
    const d2 = dLat * dLat + dLon * dLon;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      best = w;
    }
  }
  return best;
}

module.exports = {
  ALGERIA_BOUNDS,
  ALGERIA_BOUNDARY_FEATURE,
  ALGERIA_WILAYAS,
  isInsideAlgeria,
  findNearestWilaya
};
