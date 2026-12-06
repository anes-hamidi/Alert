# Operator Runbook — Nidaa Aman (نداء أمان)

## 1. Workstation & Operator Sign-In
1. Verify operator belongs to an active **preapproved workstation** (`GET /api/workstations`, e.g., `WS-ALGIERS-HQ`, `WS-ORAN-OPS`).
2. Authenticate via `POST /api/auth/login` with email, password, 6-digit **TOTP MFA** code, and bound `workstationId`.

## 2. Activating a Missing Child Alert (Two-Person Approval)
1. **Create Draft:** Operator fills child details, verifies coordinates are inside Algeria, uses `GET /api/policy/radius` guidance, and submits `POST /api/alerts` (`status = DRAFT`).
2. **First Approval:** Operator reviews details and triggers `POST /api/alerts/:id/submit` (`DRAFT -> PENDING_APPROVAL`).
3. **Second Approval:** A **different** `authority_approver` on a preapproved workstation triggers `POST /api/alerts/:id/approve` (`PENDING_APPROVAL -> ACTIVE`), dispatching instant SSE/Push/CBC channels.

## 3. Updating Radius / Epicenter & Requesting Volunteers
- New verified sighting -> `PATCH /api/alerts/:id` shifts epicenter or expands radius (`<= 50 km` hard cap), emitting `UPDATED` status and CAP `Update` XML.
- Request nearby volunteers via `POST /api/alerts/:id/volunteer-requests`; only deploy volunteers whose status transitions to `approved`.

## 4. Closing an Alert (`FOUND_SAFE` / `CANCELLED` / `EXPIRED`)
- Call `POST /api/alerts/:id/resolve` with `{"resolutionType": "FOUND_SAFE"}`.
- Verify CAP `Cancel` message (`GET /api/alerts/:id/cap`) and audit trail (`GET /api/alerts/:id/audit`).

## 5. Failover & Dependency Degraded Mode
- **OSRM down:** Circuit breaker opens automatically; perimeter exits & sector routing fall back cleanly to MVT/compass perimeter model.
- **Database failover:** Check `GET /api/ready`; promote standby PostgreSQL instance and run `scripts/backup-restore.sh restore <dump> <db_url>` if needed.
- **API node failure:** Nginx load balancer routes around failed `api-1`/`api-2` replica; SSE clients reconnect seamlessly via `Last-Event-ID`.
