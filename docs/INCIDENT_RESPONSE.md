# Incident Response Plan — Nidaa Aman

1. **False Alert / Unauthorized Activation Suspected:**
   - Immediately resolve alert via `POST /api/alerts/:id/resolve` (`resolutionType: "CANCELLED"`), which emits a CAP `Cancel` message.
   - Revoke compromised operator or workstation via `PATCH /api/workstations/:id/approval` (`isActive: false`) and inspect `audit_log`.
2. **Drill Leakage Attempt:**
   - All external channels (`push`, `sms`, `cbc`) enforce `assertChannelAllowedForAlert` and DB `CHECK` constraints blocking `is_drill = TRUE`. Investigate any `DRILL_ISOLATION_VIOLATION` log alerts immediately.
3. **Upload / Abuse Burst:**
   - Enable strict `requireSightingCaptcha` / `requireDeviceAttestation` flags and tighten `RATE_LIMIT_IP_MAX` / `RATE_LIMIT_DEVICE_MAX` via environment config.
4. **Data Breach / PII Exposure:**
   - Trigger `POST /api/admin/retention-sweep`, rotate `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `TOTP_ENCRYPTION_KEY`, and `WORKSTATION_SIGNING_SECRET`, and notify ANPDP within statutory Law 18-07 timelines.
