/**
 * Operator SMS Gateway Adapter (mock/sandbox default + HTTP webhook interface).
 * Requires commercial/regulatory operator SMS aggregator credentials for live mode.
 */

const { assertChannelAllowedForAlert } = require('../alertStateMachine');

class SmsAdapter {
  constructor({
    mode = process.env.SMS_MODE || 'mock',
    gatewayUrl = process.env.SMS_GATEWAY_URL || '',
    apiKey = process.env.SMS_GATEWAY_API_KEY || ''
  } = {}) {
    this.channel = 'sms';
    this.mode = mode;
    this.gatewayUrl = gatewayUrl;
    this.apiKey = apiKey;
    this.sentLog = [];
  }

  buildSmsText(alert) {
    return `[نداء أمان] اختفاء طفل: ${alert.childName} (${alert.age}س) في ${alert.areaName}. الملابس: ${alert.clothing}. للابلاغ: ${alert.contactPhone}`;
  }

  async send({ alert, device }) {
    assertChannelAllowedForAlert(alert, this.channel);
    const to = device?.contact || device?.phone;
    const text = this.buildSmsText(alert);

    if (this.mode === 'live' && this.gatewayUrl && this.apiKey && to) {
      const res = await fetch(this.gatewayUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({ to, text, alertId: alert.id })
      });
      if (!res.ok) throw new Error(`SMS gateway HTTP ${res.status}`);
      const json = await res.json().catch(() => ({}));
      return { ok: true, provider: 'sms_gateway_live', providerRef: json.messageId || `sms-${Date.now()}` };
    }

    const receipt = {
      ok: true,
      provider: 'sms_sandbox_mock',
      providerRef: `MOCK-SMS-${alert.id}-${device?.id || 'unknown'}`,
      to: to || null,
      text
    };
    this.sentLog.push(receipt);
    return receipt;
  }
}

module.exports = { SmsAdapter };
