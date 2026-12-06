/**
 * Push Notification Adapter (FCM Android high-priority + APNs iOS Critical Alerts behind entitlement flag).
 * Ships with deterministic mock/sandbox mode and clean production transport interface.
 */

const { assertChannelAllowedForAlert } = require('../alertStateMachine');

class PushAdapter {
  constructor({
    mode = process.env.PUSH_MODE || 'mock',
    fcmEndpoint = process.env.FCM_ENDPOINT || '',
    fcmServerKey = process.env.FCM_SERVER_KEY || '',
    enableIosCriticalAlerts = process.env.ENABLE_IOS_CRITICAL_ALERTS === 'true'
  } = {}) {
    this.channel = 'push';
    this.mode = mode;
    this.fcmEndpoint = fcmEndpoint;
    this.fcmServerKey = fcmServerKey;
    this.enableIosCriticalAlerts = Boolean(enableIosCriticalAlerts);
    this.sentLog = [];
  }

  buildPayload({ alert, device, topics }) {
    const isCritical = alert.urgency === 'CRITICAL';
    const title = `🚨 نداء أمان: ${alert.childName} (${alert.age} سنوات)`;
    const body = `${alert.areaName} — النطاق ${alert.radiusKm} كم — اتصل: ${alert.contactPhone}`;

    const android = {
      priority: 'high',
      ttl: '3600s',
      notification: {
        channel_id: 'nidaa_critical_bypass_dnd',
        sound: 'emergency_siren',
        visibility: 'PUBLIC',
        default_vibrate_timings: false
      },
      data: {
        fullScreenIntent: 'true',
        bypassDnd: 'true',
        alertId: alert.id,
        lat: String(alert.lat),
        lon: String(alert.lon),
        radiusKm: String(alert.radiusKm)
      }
    };

    const apns = {
      headers: {
        'apns-priority': '10'
      },
      payload: {
        aps: {
          alert: { title, body },
          // Requires explicit Apple Critical Alerts entitlement approval!
          ...(this.enableIosCriticalAlerts && isCritical
            ? { 'interruption-level': 'critical', sound: { critical: 1, name: 'emergency.caf', volume: 1.0 } }
            : { 'interruption-level': 'time-sensitive', sound: 'default' })
        }
      }
    };

    return {
      title,
      body,
      topicCondition: topics && topics.length ? topics : null,
      token: device?.pushToken || null,
      android,
      apns,
      iosCriticalEntitlementActive: this.enableIosCriticalAlerts
    };
  }

  async send({ alert, device, topics }) {
    assertChannelAllowedForAlert(alert, this.channel);
    const payload = this.buildPayload({ alert, device, topics });

    if (this.mode === 'live' && this.fcmEndpoint && this.fcmServerKey && device?.pushToken) {
      const res = await fetch(this.fcmEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.fcmServerKey}`
        },
        body: JSON.stringify({ message: { token: device.pushToken, ...payload } })
      });
      if (!res.ok) {
        throw new Error(`FCM/APNs gateway error: HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => ({}));
      return { ok: true, provider: 'fcm_apns_live', providerRef: data.name || `push-${Date.now()}`, payload };
    }

    const receipt = {
      ok: true,
      provider: 'push_sandbox_mock',
      providerRef: `MOCK-PUSH-${alert.id}-${device?.id || 'topic'}`,
      payload
    };
    this.sentLog.push(receipt);
    return receipt;
  }
}

module.exports = { PushAdapter };
