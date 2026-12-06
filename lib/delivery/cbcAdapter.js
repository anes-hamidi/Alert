/**
 * Cell Broadcast Center (CBC) Adapter for OASIS CAP v1.2 dispatch.
 * Live CBC transmission requires official CBE authority status + ARPCE/operator mTLS VPN integration.
 */

const { assertChannelAllowedForAlert } = require('../alertStateMachine');
const { buildCapXml } = require('../cap');

class CbcAdapter {
  constructor({
    mode = process.env.CBC_MODE || 'mock',
    gatewayUrl = process.env.CBC_GATEWAY_URL || '',
    clientToken = process.env.CBC_CLIENT_TOKEN || ''
  } = {}) {
    this.channel = 'cbc';
    this.mode = mode;
    this.gatewayUrl = gatewayUrl;
    this.clientToken = clientToken;
    this.sentLog = [];
  }

  async send({ alert }) {
    assertChannelAllowedForAlert(alert, this.channel);
    const capXml = buildCapXml(alert);

    if (this.mode === 'live' && this.gatewayUrl && this.clientToken) {
      const res = await fetch(this.gatewayUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          Authorization: `Bearer ${this.clientToken}`
        },
        body: capXml
      });
      if (!res.ok) throw new Error(`CBC gateway HTTP ${res.status}`);
      return { ok: true, provider: 'cbc_live_gateway', providerRef: `CBC-${alert.id}` };
    }

    const receipt = {
      ok: true,
      provider: 'cbc_sandbox_mock',
      providerRef: `MOCK-CBC-${alert.id}`,
      bytes: Buffer.byteLength(capXml, 'utf8')
    };
    this.sentLog.push(receipt);
    return receipt;
  }
}

module.exports = { CbcAdapter };
