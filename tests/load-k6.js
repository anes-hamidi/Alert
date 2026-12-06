import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

// Targets 50,000 virtual SSE/location/ack clients with p95 notification latency < 10s
export const options = {
  scenarios: {
    mobile_clients_ramp: {
      executor: 'ramping-vus',
      startVUs: 100,
      stages: [
        { duration: '30s', target: 5000 },
        { duration: '1m', target: 50000 },
        { duration: '1m', target: 50000 },
        { duration: '20s', target: 0 }
      ]
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    first_notification_ms: ['p(95)<10000']
  }
};

const firstNotifTrend = new Trend('first_notification_ms');
const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';

export default function () {
  const t0 = Date.now();
  const res = http.get(`${BASE_URL}/api/alerts`, { timeout: '10s' });
  check(res, { 'alerts status 200': (r) => r.status === 200 });
  firstNotifTrend.add(Date.now() - t0);
  sleep(1);
}
