/**
 * Privacy by Design & Data Retention Engine (aligned with Algeria Law 18-07):
 * - Anonymizes resolved alert personal data (child name, photo, reporter phone) after retention TTL
 * - Clears expired device fine coordinates beyond LOCATION_TTL_HOURS
 * - Records retention actions in the immutable audit_log
 */

async function runRetentionSweep(repo, {
  resolvedAlertTtlDays = Number(process.env.RESOLVED_ALERT_RETENTION_DAYS || 30),
  deviceLocationTtlHours = Number(process.env.DEVICE_LOCATION_TTL_HOURS || 24),
  nowMs = Date.now()
} = {}) {
  const alertCutoffMs = nowMs - resolvedAlertTtlDays * 24 * 3600 * 1000;
  const deviceCutoffMs = nowMs - deviceLocationTtlHours * 3600 * 1000;
  const summary = { anonymizedAlerts: 0, purgedDeviceLocations: 0 };

  if (repo.driver === 'json') {
    const store = repo._read();
    for (const a of store.alerts) {
      const isResolved = a.status === 'RESOLVED' || a.status === 'FOUND_SAFE' || a.status === 'CANCELLED' || a.status === 'EXPIRED';
      const refIso = a.resolvedAt || a.updatedAt || a.createdAt;
      const refMs = refIso ? new Date(refIso).getTime() : nowMs;
      if (isResolved && refMs <= alertCutoffMs && !a.anonymizedAt) {
        a.childName = '[ANONYMIZED]';
        a.description = '[ANONYMIZED]';
        a.clothing = '[ANONYMIZED]';
        a.photoDataUrl = '';
        a.contactPhone = '[REDACTED]';
        for (const s of a.sightings || []) {
          s.reporterPhone = '[REDACTED]';
          s.reporterDeviceId = '[REDACTED]';
        }
        a.anonymizedAt = new Date(nowMs).toISOString();
        summary.anonymizedAlerts += 1;
      }
    }
    for (const d of store.devices) {
      const seenMs = d.lastLocationAt ? new Date(d.lastLocationAt).getTime() : 0;
      if (seenMs > 0 && seenMs <= deviceCutoffMs && (d.lat !== null || d.lon !== null)) {
        d.lat = null;
        d.lon = null;
        summary.purgedDeviceLocations += 1;
      }
    }
    if (summary.anonymizedAlerts > 0 || summary.purgedDeviceLocations > 0) {
      repo._pushAudit(store, {
        actorRole: 'retention_job',
        action: 'LAW_18_07_RETENTION_SWEEP',
        entityType: 'system',
        entityId: 'retention',
        details: summary
      });
      repo._write(store);
    }
    return summary;
  }

  // PostgreSQL retention queries
  const { withTransaction } = require('../db/postgres');
  await withTransaction(async (client) => {
    const alertCutoffIso = new Date(alertCutoffMs).toISOString();
    const devCutoffIso = new Date(deviceCutoffMs).toISOString();
    const resAlerts = await client.query(
      `
      UPDATE alerts SET
        child_name = '[ANONYMIZED]',
        description = '[ANONYMIZED]',
        clothing = '[ANONYMIZED]',
        photo_url = NULL,
        contact_phone = '[REDACTED]'
      WHERE status = 'RESOLVED'
        AND COALESCE(resolved_at, updated_at, created_at) <= $1
        AND child_name <> '[ANONYMIZED]'
      RETURNING id
      `,
      [alertCutoffIso]
    );
    summary.anonymizedAlerts = resAlerts.rowCount || 0;

    const resDevs = await client.query(
      `UPDATE devices SET last_location = NULL WHERE last_seen_at <= $1 AND last_location IS NOT NULL`,
      [devCutoffIso]
    );
    summary.purgedDeviceLocations = resDevs.rowCount || 0;

    if (summary.anonymizedAlerts > 0 || summary.purgedDeviceLocations > 0) {
      await client.query(
        `INSERT INTO audit_log (actor_role, action, entity_type, entity_id, details) VALUES ('retention_job', 'LAW_18_07_RETENTION_SWEEP', 'system', 'retention', $1)`,
        [JSON.stringify(summary)]
      );
    }
  });
  return summary;
}

module.exports = { runRetentionSweep };
