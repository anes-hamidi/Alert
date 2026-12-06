/**
 * Multi-Channel Delivery Coordinator:
 * - Tracks per-device delivery_receipts (sent / delivered / seen)
 * - Enforces drill vs production isolation (drills ONLY use 'sse')
 * - Escalates unacknowledged devices to fallback channels after ACK_ESCALATION_SEC
 */

const { assertChannelAllowedForAlert } = require('../alertStateMachine');
const { buildTopicsForAlert, selectTargetDevicesFallback } = require('../targeting');

class DeliveryCoordinator {
  constructor({ repo, pushAdapter, smsAdapter, cbcAdapter, escalationSec = 30, metrics = null } = {}) {
    this.repo = repo;
    this.pushAdapter = pushAdapter;
    this.smsAdapter = smsAdapter;
    this.cbcAdapter = cbcAdapter;
    this.escalationSec = escalationSec;
    this.metrics = metrics;
    this.pendingTimers = new Map();
  }

  async dispatchAlert({ alert, devices, scheduleEscalation = false }) {
    const topics = buildTopicsForAlert(alert);
    const targets = selectTargetDevicesFallback(devices || [], alert);
    const results = { topics, targetedCount: targets.length, sseSent: 0, pushSent: 0, cbcSent: false, smsEscalated: 0 };

    // Always record SSE receipts (allowed for both drill and production)
    for (const dev of targets) {
      assertChannelAllowedForAlert(alert, 'sse');
      await this.repo.recordDeliveryReceipt({
        alertId: alert.id,
        deviceId: dev.id,
        channel: 'sse',
        status: 'sent',
        isDrill: Boolean(alert.isDrill),
        providerRef: `SSE-${alert.id}`
      });
      this.metrics?.recordDelivery?.('sse', 'sent');
      results.sseSent += 1;
    }

    // Strict Drill Isolation: drills NEVER touch push, sms, or cbc!
    if (alert.isDrill) {
      return results;
    }

    // Production Dispatch: Push + CBC
    if (this.cbcAdapter) {
      try {
        await this.cbcAdapter.send({ alert });
        this.metrics?.recordDelivery?.('cbc', 'sent');
        results.cbcSent = true;
      } catch {
        this.metrics?.recordDelivery?.('cbc', 'failed');
      }
    }

    if (this.pushAdapter) {
      for (const dev of targets) {
        try {
          const r = await this.pushAdapter.send({ alert, device: dev, topics });
          await this.repo.recordDeliveryReceipt({
            alertId: alert.id,
            deviceId: dev.id,
            channel: 'push',
            status: 'sent',
            isDrill: false,
            providerRef: r.providerRef
          });
          this.metrics?.recordDelivery?.('push', 'sent');
          results.pushSent += 1;
        } catch {
          this.metrics?.recordDelivery?.('push', 'failed');
        }
      }
    }

    if (scheduleEscalation && this.smsAdapter && targets.length > 0) {
      const key = alert.id;
      const t = setTimeout(() => {
        this.escalateUnacknowledged(alert, targets).catch(() => {});
        this.pendingTimers.delete(key);
      }, this.escalationSec * 1000);
      t.unref?.();
      this.pendingTimers.set(key, t);
    }

    return results;
  }

  async escalateUnacknowledged(alert, devices) {
    if (alert.isDrill || !this.smsAdapter) return { escalated: 0 };
    const receipts = await this.repo.listDeliveryReceipts?.(alert.id) || [];
    const ackedDevices = new Set(
      receipts
        .filter((r) => r.status === 'delivered' || r.status === 'seen')
        .map((r) => r.deviceId)
    );

    let escalated = 0;
    for (const dev of devices) {
      if (ackedDevices.has(dev.id)) continue;
      if (!dev.contact && !dev.phone) continue;
      try {
        const res = await this.smsAdapter.send({ alert, device: dev });
        await this.repo.recordDeliveryReceipt({
          alertId: alert.id,
          deviceId: dev.id,
          channel: 'sms',
          status: 'sent',
          isDrill: false,
          providerRef: res.providerRef
        });
        this.metrics?.recordDelivery?.('sms', 'sent');
        escalated += 1;
      } catch {
        this.metrics?.recordDelivery?.('sms', 'failed');
      }
    }
    return { escalated };
  }

  async recordAck({ alert, deviceId, channel = 'sse', status = 'seen' }) {
    assertChannelAllowedForAlert(alert, channel);
    const rec = await this.repo.recordDeliveryReceipt({
      alertId: alert.id,
      deviceId,
      channel,
      status,
      isDrill: Boolean(alert.isDrill),
      providerRef: `ACK-${status}`
    });
    this.metrics?.recordDelivery?.(channel, status);
    return rec;
  }

  close() {
    for (const t of this.pendingTimers.values()) clearTimeout(t);
    this.pendingTimers.clear();
  }
}

module.exports = { DeliveryCoordinator };
