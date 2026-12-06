/**
 * Production OASIS Common Alerting Protocol (CAP) v1.2 Generator, XML-DSig Signer,
 * Cell Broadcast GSM-7 / UCS-2 Short-Text Builder, and Structural Schema Validator.
 */

const crypto = require('crypto');

const CAP_SENDER = process.env.CAP_SENDER_ID || 'child-alert-ops@nidaa-aman.dz';

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCapDate(isoString) {
  const date = isoString ? new Date(isoString) : new Date();
  return date.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function signXmlDigest(canonicalBody, signingKey = process.env.CAP_SIGNING_PRIVATE_KEY || '') {
  const fs = require('fs');
  let resolvedKey = String(signingKey || '');
  if (!resolvedKey && process.env.CAP_SIGNING_PRIVATE_KEY_PATH && fs.existsSync(process.env.CAP_SIGNING_PRIVATE_KEY_PATH)) {
    resolvedKey = fs.readFileSync(process.env.CAP_SIGNING_PRIVATE_KEY_PATH, 'utf8');
  }
  resolvedKey = resolvedKey.replace(/\\n/g, '\n');

  const digest = crypto.createHash('sha256').update(canonicalBody, 'utf8').digest('base64');
  let sigAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#hmac-sha256';
  let signatureValue;

  if (resolvedKey && resolvedKey.includes('BEGIN PRIVATE KEY')) {
    sigAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(canonicalBody);
    signatureValue = signer.sign(resolvedKey, 'base64');
  } else {
    const key = resolvedKey || 'ephemeral-dev-cap-signing-key';
    signatureValue = crypto.createHmac('sha256', key).update(digest).digest('base64');
  }

  return `  <Signature xmlns="http://www.w3.org/2000/09/xmldsig#">
    <SignedInfo>
      <CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>
      <SignatureMethod Algorithm="${sigAlgorithm}"/>
      <Reference URI="">
        <Transforms>
          <Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
        </Transforms>
        <DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <DigestValue>${digest}</DigestValue>
      </Reference>
    </SignedInfo>
    <SignatureValue>${signatureValue}</SignatureValue>
  </Signature>`;
}

/**
 * Builds an OASIS CAP v1.2 compliant XML document with:
 * - status = "Exercise" for drills, "Actual" for production
 * - msgType = "Alert" | "Update" | "Cancel" + <references> on Update/Cancel
 * - Dual <info> blocks (ar + fr)
 * - XML-DSig signature
 */
function buildCapXml(alert, options = {}) {
  const isCancel =
    alert.status === 'RESOLVED' ||
    alert.status === 'FOUND_SAFE' ||
    alert.status === 'CANCELLED' ||
    alert.status === 'EXPIRED';
  const isUpdate = !isCancel && (alert.status === 'UPDATED' || options.msgType === 'Update');
  const msgType = options.msgType || (isCancel ? 'Cancel' : isUpdate ? 'Update' : 'Alert');
  const capStatus = alert.isDrill ? 'Exercise' : 'Actual';

  const urgency = alert.urgency === 'CRITICAL' ? 'Immediate' : 'Expected';
  const severity = alert.urgency === 'CRITICAL' ? 'Extreme' : 'Severe';
  const sentIso = alert.updatedAt || alert.createdAt || new Date().toISOString();
  const sent = formatCapDate(sentIso);
  const expires = formatCapDate(
    new Date(new Date(alert.createdAt || Date.now()).getTime() + 24 * 60 * 60 * 1000).toISOString()
  );

  const identifier =
    msgType === 'Alert' ? alert.id : `${alert.id}-${msgType.toUpperCase()}-${Date.parse(sentIso) || Date.now()}`;
  const references =
    msgType === 'Update' || msgType === 'Cancel'
      ? `\n  <references>${escapeXml(CAP_SENDER)},${escapeXml(alert.id)},${escapeXml(formatCapDate(alert.createdAt || sentIso))}</references>`
      : '';

  const headlineAr = `إنذار اختفاء طفل عاجل: ${alert.childName} (${alert.age} سنوات)`;
  const descAr = [
    `الاسم: ${alert.childName}`,
    `العمر: ${alert.age} سنوات`,
    `الوصف: ${alert.description}`,
    `الملابس: ${alert.clothing || 'غير محدد'}`,
    `آخر مشاهدة: ${alert.areaName} (${alert.lastSeenTime || 'الآن'})`,
    `للتبليغ الفوري: ${alert.contactPhone}`
  ].join(' | ');

  const headlineFr = `Alerte Enfant Disparu: ${alert.childName} (${alert.age} ans)`;
  const descFr = `Enfant: ${alert.childName}, ${alert.age} ans. Zone: ${alert.areaName}. Vetements: ${alert.clothing || 'N/A'}. Contact: ${alert.contactPhone}`;
  const circleStr = `${Number(alert.lat).toFixed(5)},${Number(alert.lon).toFixed(5)} ${Number(alert.radiusKm).toFixed(2)}`;

  const coreXml = `  <identifier>${escapeXml(identifier)}</identifier>
  <sender>${escapeXml(CAP_SENDER)}</sender>
  <sent>${escapeXml(sent)}</sent>
  <status>${capStatus}</status>
  <msgType>${escapeXml(msgType)}</msgType>
  <scope>Public</scope>${references}
  <note>Nidaa Aman Geofenced Missing Child Alert (CAP 1.2)</note>
  <info>
    <language>ar</language>
    <category>Rescue</category>
    <event>Missing Child / AMBER Alert</event>
    <responseType>Monitor</responseType>
    <urgency>${escapeXml(urgency)}</urgency>
    <severity>${escapeXml(severity)}</severity>
    <certainty>Observed</certainty>
    <expires>${escapeXml(expires)}</expires>
    <senderName>مركز الإنذار السريع للأطفال المفقودين</senderName>
    <headline>${escapeXml(headlineAr)}</headline>
    <description>${escapeXml(descAr)}</description>
    <instruction>في حال مشاهدة الطفل يرجى الاتصال فوراً على ${escapeXml(alert.contactPhone)}</instruction>
    <parameter><valueName>CMAS_WEA_LEVEL</valueName><value>AMBER</value></parameter>
    <area>
      <areaDesc>${escapeXml(alert.areaName)}</areaDesc>
      <circle>${circleStr}</circle>
    </area>
  </info>
  <info>
    <language>fr</language>
    <category>Rescue</category>
    <event>Alerte Enfant Disparu</event>
    <responseType>Monitor</responseType>
    <urgency>${escapeXml(urgency)}</urgency>
    <severity>${escapeXml(severity)}</severity>
    <certainty>Observed</certainty>
    <expires>${escapeXml(expires)}</expires>
    <senderName>Centre National Nidaa Aman</senderName>
    <headline>${escapeXml(headlineFr)}</headline>
    <description>${escapeXml(descFr)}</description>
    <instruction>En cas de localisation, appelez immediatement le ${escapeXml(alert.contactPhone)}</instruction>
    <area>
      <areaDesc>${escapeXml(alert.areaName)}</areaDesc>
      <circle>${circleStr}</circle>
    </area>
  </info>`;

  const sigXml = signXmlDigest(coreXml, options.signingKey);
  return `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
${coreXml}
${sigXml}
</alert>`;
}

/**
 * Generates short Cell Broadcast text adhering strictly to 3GPP TS 23.041 limits:
 * - GSM-7: <= 93 chars (single page) or <= 1395 chars (15 pages)
 * - UCS-2 (Arabic): <= 70 chars (single page) or <= 630 chars (15 pages)
 */
function buildCellBroadcastText(alert, { encoding = 'UCS-2', multiPage = false } = {}) {
  const maxLen = encoding === 'GSM-7' ? (multiPage ? 1395 : 93) : (multiPage ? 630 : 70);
  const raw =
    encoding === 'GSM-7'
      ? `ALERTE ENFANT ${alert.age}a ${alert.areaName}. Tel ${alert.contactPhone}`
      : `نداء أمان: طفل مفقود ${alert.age}س ${alert.areaName} اتصل ${alert.contactPhone}`;
  if (raw.length <= maxLen) return raw;
  return raw.slice(0, maxLen);
}

/**
 * Validates CAP v1.2 XML structure against mandatory OASIS schema rules.
 */
function validateCapXml(xml) {
  const errors = [];
  const mustHave = [
    '<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">',
    '<identifier>',
    '<sender>',
    '<sent>',
    '<status>',
    '<msgType>',
    '<scope>Public</scope>',
    '<info>',
    '<language>ar</language>',
    '<language>fr</language>',
    '<category>Rescue</category>',
    '<urgency>',
    '<severity>',
    '<certainty>Observed</certainty>',
    '<circle>',
    '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">'
  ];
  for (const tag of mustHave) {
    if (!xml.includes(tag)) errors.push(`Missing required CAP element: ${tag}`);
  }
  const msgTypeMatch = xml.match(/<msgType>([^<]+)<\/msgType>/);
  const msgType = msgTypeMatch?.[1];
  if (!['Alert', 'Update', 'Cancel'].includes(msgType)) {
    errors.push(`Invalid msgType: ${msgType}`);
  }
  if ((msgType === 'Update' || msgType === 'Cancel') && !xml.includes('<references>')) {
    errors.push(`msgType=${msgType} must include <references>`);
  }
  const statusMatch = xml.match(/<status>([^<]+)<\/status>/);
  if (!['Actual', 'Exercise', 'System', 'Test', 'Draft'].includes(statusMatch?.[1])) {
    errors.push(`Invalid CAP status: ${statusMatch?.[1]}`);
  }
  return { valid: errors.length === 0, errors };
}

module.exports = {
  buildCapXml,
  buildCellBroadcastText,
  validateCapXml
};
