# Required External Agreements & Regulatory Approvals

Nidaa Aman includes clean adapter interfaces and sandbox/mock implementations for external carrier & OS-level emergency channels. **The following cannot operate in live production without formal third-party agreements:**

1. **Cell Broadcast Center (CBC) Gateway Integration:**
   - Formal designation as an authorized **Cell Broadcast Entity (CBE)** by competent Algerian public authorities (Ministry of Interior, Civil Protection / Protection Civile, DGSN / National Gendarmerie).
   - Regulatory authorization from **ARPCE** (Autorité de Régulation de la Poste et des Communications Électroniques).
   - Technical onboarding with Algerian mobile network operators (Mobilis, Djezzy, Ooredoo) over dedicated IPsec VPN + Mutual TLS PKI, plus sandbox cell testing against 3GPP TS 23.041 / OASIS CAP 1.2.
2. **Operator SMS Aggregator Gateway:**
   - Commercial/governmental short-code & high-throughput SMPP/HTTP API contract with operators to enable live `SmsAdapter` escalation.
3. **Apple Critical Alerts Entitlement (`com.apple.developer.usernotifications.critical-alerts`):**
   - Formal Apple Developer Program entitlement approval required before enabling `ENABLE_IOS_CRITICAL_ALERTS=true` in APNs payloads and `Runner.entitlements`.
4. **Google Play Sensitive Permissions Declaration:**
   - Play Console approval for `USE_FULL_SCREEN_INTENT` and `ACCESS_BACKGROUND_LOCATION` as a public safety/emergency alerting app.
5. **Licensed High-Resolution Satellite / Map Tiles (Optional):**
   - Replace public Esri/OSM endpoints with self-hosted `tileserver-gl` Algeria extracts or commercial licensed imagery agreements before high-volume nationwide traffic.
