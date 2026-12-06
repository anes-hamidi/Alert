# Privacy by Design & Data Protection Plan (Algeria Law 18-07)

## Implemented Technical Controls
- **Data Minimization:** Devices compute exact geofence proximity on-device (`public/phone.js`, `mobile_flutter/`) and transmit only quantized coarse grid coordinates (~2 km / geohash-5) + wilaya topic subscriptions.
- **Explicit Opt-In Consent:** Volunteers cannot register without `consentAccepted: true` (`lib/validation.js`) and explicitly approve/decline alert participation requests (`volunteer_participation_requests`).
- **Retention & Anonymization (`lib/retention.js`):** Automated retention sweep anonymizes resolved child/reporter PII (`childName`, `photo`, `contactPhone`) after `RESOLVED_ALERT_RETENTION_DAYS` and purges fine device coordinates older than `DEVICE_LOCATION_TTL_HOURS`.
- **Sensitive Access Auditing:** Privileged reads of `delivery_receipts` and all state mutations log actor, workstation ID, IP, request ID, and timestamp in append-only `audit_log`.
- **Upload Sanitization (`lib/uploads.js`):** Strips EXIF/GPS/IPTC metadata segments before persistence outside web root.

## Items Requiring Formal Legal Review (ANPDP & Authorities)
1. Registration & prior authorization/declaration with **ANPDP** (Autorité Nationale de Protection des Données à Caractère Personnel) under Law 18-07 (processing minor data & biometric/photo data).
2. Exact statutory retention period (`RESOLVED_ALERT_RETENTION_DAYS` = 30 days vs judicial/police archiving obligations for unresolved or criminal cases).
3. Lawful basis & public-interest exemption wording in the volunteer/citizen privacy notice (Arabic & French).
4. Cross-border data transfer review (verifying 100% in-country Algerian hosting for PostgreSQL, Redis, S3 object storage, OSRM, and tiles).
