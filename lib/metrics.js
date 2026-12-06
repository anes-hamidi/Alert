/**
 * Prometheus Observability Metrics using prom-client.
 */

const client = require('prom-client');

function createMetricsRegistry() {
  const register = new client.Registry();
  client.collectDefaultMetrics({ register, prefix: 'nidaa_' });

  const timeToFirstNotificationSec = new client.Histogram({
    name: 'nidaa_time_to_first_notification_seconds',
    help: 'Latency from alert activation to first SSE/Push dispatch (seconds)',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [register]
  });

  const deliveryCounter = new client.Counter({
    name: 'nidaa_delivery_total',
    help: 'Alert delivery events per channel and status',
    labelNames: ['channel', 'status'],
    registers: [register]
  });

  const sseClientsGauge = new client.Gauge({
    name: 'nidaa_sse_connected_clients',
    help: 'Currently connected SSE streams',
    registers: [register]
  });

  const queueDepthGauge = new client.Gauge({
    name: 'nidaa_enrichment_queue_depth',
    help: 'Pending urban enrichment queue depth',
    registers: [register]
  });

  const httpErrorsCounter = new client.Counter({
    name: 'nidaa_http_errors_total',
    help: 'HTTP 4xx/5xx error counts',
    labelNames: ['method', 'status'],
    registers: [register]
  });

  return {
    register,
    recordTimeToFirstNotification(seconds) {
      timeToFirstNotificationSec.observe(seconds);
    },
    recordDelivery(channel, status) {
      deliveryCounter.inc({ channel: String(channel), status: String(status) });
    },
    setSseClients(n) {
      sseClientsGauge.set(n);
    },
    setQueueDepth(n) {
      queueDepthGauge.set(n);
    },
    recordHttpError(method, status) {
      httpErrorsCounter.inc({ method: String(method), status: String(status) });
    }
  };
}

module.exports = { createMetricsRegistry };
