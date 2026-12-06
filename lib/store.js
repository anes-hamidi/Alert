const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_DEVICES = [
  { id: 'dev-101', label: 'هاتف مواطن #101 (وسط المدينة)', lat: 36.758, lon: 3.052, kind: 'citizen', armed: true },
  { id: 'dev-102', label: 'هاتف مواطن #102 (الحي الشرقي)', lat: 36.749, lon: 3.081, kind: 'citizen', armed: true },
  { id: 'dev-103', label: 'دورية بحث ميدانية #03', lat: 36.767, lon: 3.044, kind: 'responder', armed: true },
  { id: 'dev-104', label: 'هاتف مواطن #104 (الضاحية الغربية)', lat: 36.736, lon: 2.995, kind: 'citizen', armed: true },
  { id: 'dev-105', label: 'هاتف مواطن #105 (جنوب شرق)', lat: 36.705, lon: 3.125, kind: 'citizen', armed: true },
  { id: 'dev-106', label: 'هاتف مواطن #106 (خارج النطاق البعيد)', lat: 36.645, lon: 3.185, kind: 'citizen', armed: true }
];

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    const initial = {
      alerts: [],
      devices: DEFAULT_DEVICES,
      volunteers: []
    };
    fs.writeFileSync(STORE_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
      devices: Array.isArray(parsed.devices) && parsed.devices.length > 0 ? parsed.devices : DEFAULT_DEVICES,
      volunteers: Array.isArray(parsed.volunteers) ? parsed.volunteers : []
    };
  } catch {
    return { alerts: [], devices: DEFAULT_DEVICES, volunteers: [] };
  }
}

function readStore() {
  return ensureStore();
}

function writeStore(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STORE_PATH, JSON.stringify(data, null, 2), 'utf8');
}

module.exports = {
  readStore,
  writeStore,
  DEFAULT_DEVICES
};
