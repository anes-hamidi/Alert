/**
 * Unified Data Repository supporting PostgreSQL + PostGIS (production) and JSON store (dev/test fallback).
 * Guarantees transactional audit logging, alert versioning, preapproved workstations,
 * and volunteer participation request/approval workflows in both drivers.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { evaluateTransition, assertChannelAllowedForAlert } = require('../lib/alertStateMachine');
const { generateSearchSectors, evaluateSearchCoverage } = require('../lib/geofence');
const { buildFallbackPerimeterExits } = require('../lib/urbanPartition');
const { findNearestWilaya } = require('../lib/algeriaGeo');
const { withTransaction, getPool } = require('./postgres');

const DEFAULT_DEMO_DEVICES = [
  { id: 'dev-101', label: 'هاتف مواطن #101 (وسط المدينة)', lat: 36.758, lon: 3.052, kind: 'citizen', armed: true, homeWilaya: '16' },
  { id: 'dev-102', label: 'هاتف مواطن #102 (الحي الشرقي)', lat: 36.749, lon: 3.081, kind: 'citizen', armed: true, homeWilaya: '16' },
  { id: 'dev-103', label: 'دورية بحث ميدانية #03', lat: 36.767, lon: 3.044, kind: 'responder', armed: true, homeWilaya: '16' },
  { id: 'dev-104', label: 'هاتف مواطن #104 (الضاحية الغربية)', lat: 36.736, lon: 2.995, kind: 'citizen', armed: true, homeWilaya: '16' },
  { id: 'dev-105', label: 'هاتف مواطن #105 (جنوب شرق)', lat: 36.705, lon: 3.125, kind: 'citizen', armed: true, homeWilaya: '16' },
  { id: 'dev-106', label: 'هاتف مواطن #106 (خارج النطاق البعيد)', lat: 36.645, lon: 3.185, kind: 'citizen', armed: true, homeWilaya: '16' }
];

function enrichAlertPayload(alert) {
  const securedSet = new Set(Array.isArray(alert.securedExits) ? alert.securedExits : []);
  const rawExits = Array.isArray(alert.exits) && alert.exits.length > 0
    ? alert.exits
    : buildFallbackPerimeterExits(alert.lat, alert.lon, alert.radiusKm);
  const wilaya = findNearestWilaya(alert.lat, alert.lon);
  const coverage = evaluateSearchCoverage(alert);
  return {
    ...alert,
    status: alert.status || 'DRAFT',
    wilayaCode: alert.wilayaCode || wilaya.code,
    wilayaName: alert.wilayaName || wilaya.name,
    tracks: Array.isArray(alert.tracks) ? alert.tracks : [],
    sightings: Array.isArray(alert.sightings) ? alert.sightings : [],
    clearedSectors: Array.isArray(alert.clearedSectors) ? alert.clearedSectors : [],
    sectorOverrides: alert.sectorOverrides || {},
    securedExits: Array.from(securedSet),
    exits: rawExits.map((ex) => ({ ...ex, secured: securedSet.has(ex.id) })),
    nearestRoads: Array.isArray(alert.nearestRoads) ? alert.nearestRoads : [],
    roadNetworkGeoJSON: alert.roadNetworkGeoJSON || { type: 'FeatureCollection', features: [] },
    roadStats: alert.roadStats || null,
    coverage: coverage,
    // Operational map view aliases: the interactive map consumes the operational
    // fields directly (alert.sectors / alert.corridorGeoJSON), while KPI panels read
    // the aggregated coverage object. Both shapes are provided to avoid design/runtime drift.
    sectors: coverage.sectors,
    remainingSectors: coverage.remainingSectors,
    corridorGeoJSON: coverage.corridorGeoJSON
  };
}

class JsonRepository {
  constructor({ storePath, seedDemoDevices = true }) {
    this.driver = 'json';
    this.storePath = storePath || path.join(__dirname, '..', 'data', 'store.json');
    this.seedDemoDevices = seedDemoDevices;
    this._ensure();
  }

  _ensure() {
    const dir = path.dirname(this.storePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.storePath)) {
      const init = {
        alerts: [],
        devices: this.seedDemoDevices ? DEFAULT_DEMO_DEVICES : [],
        volunteers: [],
        volunteerRequests: [],
        users: [],
        refreshTokens: [],
        workstations: [],
        alertVersions: [],
        deliveryReceipts: [],
        auditLog: []
      };
      fs.writeFileSync(this.storePath, JSON.stringify(init, null, 2), 'utf8');
    }
  }

  _read() {
    this._ensure();
    const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
    return {
      alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
      devices: Array.isArray(raw.devices) ? raw.devices : (this.seedDemoDevices ? DEFAULT_DEMO_DEVICES : []),
      volunteers: Array.isArray(raw.volunteers) ? raw.volunteers : [],
      volunteerRequests: Array.isArray(raw.volunteerRequests) ? raw.volunteerRequests : [],
      users: Array.isArray(raw.users) ? raw.users : [],
      refreshTokens: Array.isArray(raw.refreshTokens) ? raw.refreshTokens : [],
      workstations: Array.isArray(raw.workstations) ? raw.workstations : [],
      alertVersions: Array.isArray(raw.alertVersions) ? raw.alertVersions : [],
      deliveryReceipts: Array.isArray(raw.deliveryReceipts) ? raw.deliveryReceipts : [],
      auditLog: Array.isArray(raw.auditLog) ? raw.auditLog : []
    };
  }

  _write(data) {
    // Enforce append-only invariant on auditLog even in JSON fallback
    const prev = this._read();
    if (data.auditLog.length < prev.auditLog.length) {
      throw new Error('audit_log is append-only; deletions are forbidden');
    }
    fs.writeFileSync(this.storePath, JSON.stringify(data, null, 2), 'utf8');
  }

  _pushAudit(store, entry) {
    store.auditLog.push({
      id: store.auditLog.length + 1,
      actorUserId: entry.actorUserId || null,
      actorRole: entry.actorRole || 'system',
      workstationId: entry.workstationId || null,
      ipAddress: entry.ipAddress || null,
      requestId: entry.requestId || null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      fromState: entry.fromState || null,
      toState: entry.toState || null,
      details: entry.details || {},
      createdAt: new Date().toISOString()
    });
  }

  _pushVersion(store, alert, changedBy, changeReason) {
    const existing = store.alertVersions.filter((v) => v.alertId === alert.id);
    const nextNum = existing.length + 1;
    store.alertVersions.push({
      alertId: alert.id,
      versionNum: nextNum,
      changedBy: changedBy || null,
      changeReason: changeReason || null,
      snapshot: { ...alert, roadNetworkGeoJSON: undefined },
      createdAt: new Date().toISOString()
    });
  }

  // ---- Users & Tokens ----
  async getUserByEmail(email) {
    const store = this._read();
    return store.users.find((u) => u.email.toLowerCase() === String(email).toLowerCase()) || null;
  }

  async getUserById(id) {
    const store = this._read();
    return store.users.find((u) => u.id === id) || null;
  }

  async createUser(u) {
    const store = this._read();
    const user = {
      id: u.id || crypto.randomUUID(),
      email: String(u.email).toLowerCase(),
      phone: u.phone || null,
      fullName: u.fullName,
      passwordHash: u.passwordHash,
      role: u.role,
      workstationId: u.workstationId || null,
      homeWilaya: u.homeWilaya || null,
      totpSecretEnc: u.totpSecretEnc || null,
      totpEnabled: Boolean(u.totpEnabled),
      mfaRequired: Boolean(u.mfaRequired),
      isActive: u.isActive !== false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    store.users.push(user);
    this._write(store);
    return user;
  }

  async updateUserMfa(userId, { totpSecretEnc, totpEnabled }) {
    const store = this._read();
    const user = store.users.find((u) => u.id === userId);
    if (!user) return null;
    if (totpSecretEnc !== undefined) user.totpSecretEnc = totpSecretEnc;
    if (typeof totpEnabled === 'boolean') user.totpEnabled = totpEnabled;
    user.updatedAt = new Date().toISOString();
    this._write(store);
    return user;
  }

  async storeRefreshToken({ userId, tokenHash, expiresAt, issuedIp }) {
    const store = this._read();
    store.refreshTokens.push({
      id: crypto.randomUUID(),
      userId,
      tokenHash,
      expiresAt,
      revokedAt: null,
      issuedIp: issuedIp || null,
      createdAt: new Date().toISOString()
    });
    this._write(store);
  }

  async consumeRefreshToken(tokenHash) {
    const store = this._read();
    const rec = store.refreshTokens.find((t) => t.tokenHash === tokenHash);
    if (!rec || rec.revokedAt || new Date(rec.expiresAt).getTime() < Date.now()) {
      return null;
    }
    rec.revokedAt = new Date().toISOString();
    this._write(store);
    return rec;
  }

  // ---- Preapproved Workstations ----
  async listWorkstations() {
    const store = this._read();
    return store.workstations.map(({ secretHash, ...pub }) => pub);
  }

  async getWorkstationById(id) {
    const store = this._read();
    return store.workstations.find((w) => w.id === id) || null;
  }

  async upsertWorkstation(ws, auditCtx = {}) {
    const store = this._read();
    const idx = store.workstations.findIndex((w) => w.id === ws.id);
    const now = new Date().toISOString();
    const next = {
      id: ws.id,
      code: ws.code || ws.id,
      name: ws.name,
      wilayaCode: ws.wilayaCode || '16',
      ipAllowlist: Array.isArray(ws.ipAllowlist) ? ws.ipAllowlist : [],
      secretHash: ws.secretHash,
      isPreapproved: Boolean(ws.isPreapproved),
      approvedBy: ws.approvedBy || null,
      approvedAt: ws.isPreapproved ? (ws.approvedAt || now) : null,
      isActive: ws.isActive !== false,
      createdAt: idx >= 0 ? store.workstations[idx].createdAt : now,
      updatedAt: now
    };
    if (idx >= 0) store.workstations[idx] = next;
    else store.workstations.push(next);

    this._pushAudit(store, {
      ...auditCtx,
      action: idx >= 0 ? 'WORKSTATION_UPDATED' : 'WORKSTATION_REGISTERED',
      entityType: 'workstation',
      entityId: next.id,
      toState: next.isPreapproved ? 'PREAPPROVED' : 'PENDING',
      details: { code: next.code, wilayaCode: next.wilayaCode, isActive: next.isActive }
    });
    this._write(store);
    const { secretHash, ...pub } = next;
    return pub;
  }

  async setWorkstationApproval(id, { isPreapproved, isActive, approvedBy }, auditCtx = {}) {
    const store = this._read();
    const ws = store.workstations.find((w) => w.id === id);
    if (!ws) return null;
    const prevState = ws.isPreapproved ? 'PREAPPROVED' : 'PENDING';
    if (typeof isPreapproved === 'boolean') {
      ws.isPreapproved = isPreapproved;
      ws.approvedBy = isPreapproved ? approvedBy || null : null;
      ws.approvedAt = isPreapproved ? new Date().toISOString() : null;
    }
    if (typeof isActive === 'boolean') ws.isActive = isActive;
    ws.updatedAt = new Date().toISOString();

    this._pushAudit(store, {
      ...auditCtx,
      action: 'WORKSTATION_APPROVAL_CHANGED',
      entityType: 'workstation',
      entityId: ws.id,
      fromState: prevState,
      toState: ws.isPreapproved ? 'PREAPPROVED' : 'REVOKED',
      details: { isActive: ws.isActive }
    });
    this._write(store);
    const { secretHash, ...pub } = ws;
    return pub;
  }

  // ---- Alerts, State Machine, Versions, Audit ----
  async listAlerts({ includeNonActive = true } = {}) {
    const store = this._read();
    const list = includeNonActive
      ? store.alerts
      : store.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    return list.map(enrichAlertPayload);
  }

  async getAlertById(id) {
    const store = this._read();
    const found = store.alerts.find((a) => a.id === id);
    return found ? enrichAlertPayload(found) : null;
  }

  async createAlertDraft(alertObj, auditCtx = {}) {
    const store = this._read();
    const now = new Date().toISOString();
    const alert = {
      ...alertObj,
      status: 'DRAFT',
      resolutionType: null,
      createdBy: auditCtx.actorUserId || null,
      submittedWorkstationId: auditCtx.workstationId || null,
      approvedBy1: null,
      approvedWorkstation1: null,
      approvedBy2: null,
      approvedWorkstation2: null,
      sightings: [],
      tracks: [],
      clearedSectors: [],
      sectorOverrides: {},
      securedExits: [],
      createdAt: now,
      updatedAt: now
    };
    store.alerts.unshift(alert);
    this._pushVersion(store, alert, auditCtx.actorUserId, 'Initial DRAFT creation');
    this._pushAudit(store, {
      ...auditCtx,
      action: 'ALERT_DRAFT_CREATED',
      entityType: 'alert',
      entityId: alert.id,
      fromState: null,
      toState: 'DRAFT',
      details: { isDrill: Boolean(alert.isDrill), radiusKm: alert.radiusKm, wilayaCode: alert.wilayaCode }
    });
    this._write(store);
    return enrichAlertPayload(alert);
  }

  async transitionAlertState(alertId, action, actor, options = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;

    const transition = evaluateTransition(alert, action, actor, options);
    Object.assign(alert, transition.updates, { updatedAt: new Date().toISOString() });

    this._pushVersion(store, alert, actor?.id, `${action}: ${transition.fromState} -> ${transition.toState}`);
    this._pushAudit(store, {
      actorUserId: actor?.id || null,
      actorRole: actor?.role || 'system',
      workstationId: options.workstationId || null,
      ipAddress: options.ipAddress || null,
      requestId: options.requestId || null,
      action,
      entityType: 'alert',
      entityId: alert.id,
      fromState: transition.fromState,
      toState: transition.toState,
      details: {
        isDrill: Boolean(alert.isDrill),
        resolutionType: alert.resolutionType || null,
        approvedBy1: alert.approvedBy1 || null,
        approvedBy2: alert.approvedBy2 || null
      }
    });
    this._write(store);
    return { alert: enrichAlertPayload(alert), transition };
  }

  async updateAlertFields(alertId, patchFields, { reason, auditCtx = {} } = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;

    const prevStatus = alert.status;
    Object.assign(alert, patchFields);
    if ((prevStatus === 'ACTIVE' || prevStatus === 'UPDATED') && !patchFields.status) {
      alert.status = 'UPDATED';
    }
    alert.updatedAt = new Date().toISOString();

    this._pushVersion(store, alert, auditCtx.actorUserId, reason || 'Alert operational update');
    this._pushAudit(store, {
      ...auditCtx,
      action: 'ALERT_UPDATED',
      entityType: 'alert',
      entityId: alert.id,
      fromState: prevStatus,
      toState: alert.status,
      details: { reason: reason || 'update', radiusKm: alert.radiusKm, lat: alert.lat, lon: alert.lon }
    });
    this._write(store);
    return enrichAlertPayload(alert);
  }

  async addSighting(alertId, sighting, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    if (!Array.isArray(alert.sightings)) alert.sightings = [];
    alert.sightings.unshift(sighting);
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: 'SIGHTING_REPORTED',
      entityType: 'sighting',
      entityId: sighting.id,
      details: { alertId, insideGeofence: sighting.insideGeofence }
    });
    this._write(store);
    return { sighting, alert: enrichAlertPayload(alert) };
  }

  async updateSightingStatus(alertId, sightingId, status, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    const sighting = (alert.sightings || []).find((s) => s.id === sightingId);
    if (!sighting) return null;
    const prev = sighting.status;
    sighting.status = status;
    sighting.reviewedBy = auditCtx.actorUserId || null;
    sighting.reviewedAt = new Date().toISOString();
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: 'SIGHTING_REVIEWED',
      entityType: 'sighting',
      entityId: sightingId,
      fromState: prev,
      toState: status,
      details: { alertId }
    });
    this._write(store);
    return { sighting, alert: enrichAlertPayload(alert) };
  }

  async upsertTrack(alertId, trackData, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    if (!Array.isArray(alert.tracks)) alert.tracks = [];

    let track = trackData.trackId ? alert.tracks.find((t) => t.id === trackData.trackId) : null;
    if (track) {
      track.points.push(...trackData.points);
      if (trackData.roadSource) track.roadSource = trackData.roadSource;
    } else {
      track = trackData.newTrack;
      alert.tracks.push(track);
    }
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: 'TRACK_RECORDED',
      entityType: 'track',
      entityId: track.id,
      details: { alertId, pointCount: track.points.length }
    });
    this._write(store);
    return { track, alert: enrichAlertPayload(alert) };
  }

  async clearAlertTracks(alertId, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    alert.tracks = [];
    alert.clearedSectors = [];
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: 'TRACKS_CLEARED',
      entityType: 'alert',
      entityId: alertId
    });
    this._write(store);
    return enrichAlertPayload(alert);
  }

  async updateSector(alertId, sectorId, { cleared, terrain }, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    if (!Array.isArray(alert.clearedSectors)) alert.clearedSectors = [];
    if (!alert.clearedSectorMeta) alert.clearedSectorMeta = {};
    if (!alert.sectorOverrides) alert.sectorOverrides = {};
    if (typeof cleared === 'boolean') {
      const set = new Set(alert.clearedSectors);
      if (cleared) {
        set.add(sectorId);
        alert.clearedSectorMeta[sectorId] = {
          clearedBy: auditCtx.actorUserId || 'operator',
          clearedAt: new Date().toISOString()
        };
      } else {
        set.delete(sectorId);
        delete alert.clearedSectorMeta[sectorId];
      }
      alert.clearedSectors = Array.from(set);
    }
    if (terrain) alert.sectorOverrides[sectorId] = terrain;
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: 'SECTOR_UPDATED',
      entityType: 'sector',
      entityId: `${alertId}:${sectorId}`,
      details: { cleared, terrain }
    });
    this._write(store);
    return enrichAlertPayload(alert);
  }

  async toggleExit(alertId, exitId, secured, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === alertId);
    if (!alert) return null;
    const set = new Set(Array.isArray(alert.securedExits) ? alert.securedExits : []);
    if (secured) set.add(exitId);
    else set.delete(exitId);
    alert.securedExits = Array.from(set);
    alert.updatedAt = new Date().toISOString();
    this._pushAudit(store, {
      ...auditCtx,
      action: secured ? 'EXIT_SECURED' : 'EXIT_REOPENED',
      entityType: 'exit',
      entityId: `${alertId}:${exitId}`,
      toState: secured ? 'SECURED' : 'OPEN'
    });
    this._write(store);
    return enrichAlertPayload(alert);
  }

  // ---- Volunteers & Participation Approval Workflow ----
  async listVolunteers() {
    return this._read().volunteers;
  }

  async getVolunteerById(id) {
    return this._read().volunteers.find((v) => v.id === id) || null;
  }

  async createVolunteer(volunteer, device, auditCtx = {}) {
    const store = this._read();
    store.volunteers.unshift(volunteer);
    store.devices.push(device);
    this._pushAudit(store, {
      ...auditCtx,
      action: 'VOLUNTEER_REGISTERED',
      entityType: 'volunteer',
      entityId: volunteer.id,
      details: { role: volunteer.role, gpsSource: volunteer.gpsSource }
    });
    this._write(store);
    return { volunteer, volunteers: store.volunteers, devices: store.devices };
  }

  async updateVolunteer(id, patch, auditCtx = {}) {
    const store = this._read();
    const vol = store.volunteers.find((v) => v.id === id);
    if (!vol) return null;
    Object.assign(vol, patch);
    const dev = store.devices.find((d) => d.id === vol.deviceId);
    if (dev) {
      dev.armed = vol.active;
      dev.lat = vol.lat;
      dev.lon = vol.lon;
      dev.lastLocationAt = vol.lastLocationAt;
      dev.gpsSource = vol.gpsSource;
    }
    this._pushAudit(store, {
      ...auditCtx,
      action: 'VOLUNTEER_UPDATED',
      entityType: 'volunteer',
      entityId: id,
      details: patch
    });
    this._write(store);
    return { volunteer: vol, volunteers: store.volunteers, devices: store.devices };
  }

  async deleteVolunteer(id, auditCtx = {}) {
    const store = this._read();
    const idx = store.volunteers.findIndex((v) => v.id === id);
    if (idx === -1) return null;
    const [removed] = store.volunteers.splice(idx, 1);
    store.devices = store.devices.filter((d) => d.id !== removed.deviceId);
    this._pushAudit(store, {
      ...auditCtx,
      action: 'VOLUNTEER_OPTED_OUT',
      entityType: 'volunteer',
      entityId: id
    });
    this._write(store);
    return { removedId: removed.id, volunteers: store.volunteers, devices: store.devices };
  }

  async listVolunteerRequests({ alertId, volunteerId } = {}) {
    const store = this._read();
    return store.volunteerRequests.filter((r) => {
      if (alertId && r.alertId !== alertId) return false;
      if (volunteerId && r.volunteerId !== volunteerId) return false;
      return true;
    });
  }

  async requestVolunteerParticipation(reqObj, auditCtx = {}) {
    const store = this._read();
    const alert = store.alerts.find((a) => a.id === reqObj.alertId);
    const vol = store.volunteers.find((v) => v.id === reqObj.volunteerId);
    if (!alert || !vol) return null;

    const existing = store.volunteerRequests.find(
      (r) => r.alertId === reqObj.alertId && r.volunteerId === reqObj.volunteerId
    );
    const now = new Date().toISOString();
    const next = {
      id: existing ? existing.id : reqObj.id || `VREQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      alertId: reqObj.alertId,
      volunteerId: reqObj.volunteerId,
      volunteerName: vol.name,
      volunteerContact: vol.contact,
      deviceId: vol.deviceId,
      requestedBy: reqObj.requestedBy || null,
      requestedWorkstationId: reqObj.workstationId || null,
      sectorCode: reqObj.sectorCode || null,
      message: reqObj.message || 'طلب مشاركة في البحث الميداني داخل نطاق الإنذار',
      status: 'pending',
      responseNote: null,
      respondedAt: null,
      createdAt: existing ? existing.createdAt : now
    };
    if (existing) Object.assign(existing, next);
    else store.volunteerRequests.unshift(next);

    this._pushAudit(store, {
      ...auditCtx,
      action: 'VOLUNTEER_PARTICIPATION_REQUESTED',
      entityType: 'volunteer_request',
      entityId: next.id,
      toState: 'pending',
      details: { alertId: next.alertId, volunteerId: next.volunteerId, sectorCode: next.sectorCode }
    });
    this._write(store);
    return next;
  }

  async respondToVolunteerRequest(requestId, { status, responseNote }, auditCtx = {}) {
    const store = this._read();
    const rec = store.volunteerRequests.find((r) => r.id === requestId);
    if (!rec) return null;
    const prev = rec.status;
    rec.status = status; // 'approved' | 'declined'
    rec.responseNote = responseNote || null;
    rec.respondedAt = new Date().toISOString();

    this._pushAudit(store, {
      ...auditCtx,
      action: status === 'approved' ? 'VOLUNTEER_PARTICIPATION_APPROVED' : 'VOLUNTEER_PARTICIPATION_DECLINED',
      entityType: 'volunteer_request',
      entityId: rec.id,
      fromState: prev,
      toState: status,
      details: { alertId: rec.alertId, volunteerId: rec.volunteerId }
    });
    this._write(store);
    return rec;
  }

  // ---- Devices ----
  async listDevices() {
    return this._read().devices;
  }

  async upsertDeviceLocation({ deviceId, lat, lon, gpsSource, label, homeWilaya }) {
    const store = this._read();
    let device = store.devices.find((d) => d.id === deviceId);
    const now = new Date().toISOString();
    const wilaya = homeWilaya || findNearestWilaya(lat, lon).code;
    if (!device) {
      device = {
        id: deviceId,
        label: label || `هاتف مواطن (${deviceId})`,
        lat,
        lon,
        kind: 'citizen',
        armed: true,
        homeWilaya: wilaya,
        gpsSource: gpsSource || 'manual',
        lastLocationAt: now
      };
      store.devices.push(device);
    } else {
      device.lat = lat;
      device.lon = lon;
      device.lastLocationAt = now;
      if (gpsSource) device.gpsSource = gpsSource;
      if (label) device.label = label;
      if (!device.homeWilaya) device.homeWilaya = wilaya;
    }

    const linkedVol = store.volunteers.find((v) => v.deviceId === deviceId);
    if (linkedVol) {
      linkedVol.lat = lat;
      linkedVol.lon = lon;
      linkedVol.lastLocationAt = now;
      if (gpsSource) linkedVol.gpsSource = gpsSource;
    }
    this._write(store);
    return { device, linkedVol, devices: store.devices, volunteers: store.volunteers };
  }

  async listDeliveryReceipts(alertId) {
    const store = this._read();
    return store.deliveryReceipts.filter((r) => r.alertId === alertId);
  }

  async findDevicesNear(lat, lon, radiusKm) {
    const devices = (await this.listDevices()).filter((d) => d.armed !== false);
    const matches = [];
    const dLatDeg = radiusKm / 110.574;
    const dLonDeg = radiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
    for (const dev of devices) {
      if (Math.abs(dev.lat - lat) > dLatDeg || Math.abs(dev.lon - lon) > dLonDeg) continue;
      const dKm = Math.hypot((dev.lat - lat) * 110.574, (dev.lon - lon) * 111.32 * Math.cos((lat * Math.PI) / 180));
      if (dKm <= radiusKm) matches.push({ ...dev, distanceKm: Math.round(dKm * 100) / 100 });
    }
    return matches;
  }

  async recordDeliveryReceipt({ alertId, deviceId, channel, status, isDrill, providerRef }) {
    const store = this._read();
    assertChannelAllowedForAlert({ id: alertId, isDrill }, channel);
    const now = new Date().toISOString();
    let rec = store.deliveryReceipts.find(
      (r) => r.alertId === alertId && r.deviceId === deviceId && r.channel === channel
    );
    if (!rec) {
      rec = {
        id: store.deliveryReceipts.length + 1,
        alertId,
        deviceId,
        channel,
        status,
        isDrill: Boolean(isDrill),
        providerRef: providerRef || null,
        sentAt: now,
        deliveredAt: status === 'delivered' ? now : null,
        seenAt: status === 'seen' ? now : null
      };
      store.deliveryReceipts.push(rec);
    } else {
      rec.status = status;
      if (providerRef) rec.providerRef = providerRef;
      if (status === 'delivered') rec.deliveredAt = now;
      if (status === 'seen') rec.seenAt = now;
    }
    this._write(store);
    return rec;
  }

  async recordAudit(entry) {
    const store = this._read();
    this._pushAudit(store, entry);
    this._write(store);
  }

  async listAuditLogs({ entityId, limit = 100 } = {}) {
    const store = this._read();
    const items = entityId
      ? store.auditLog.filter((a) => a.entityId === entityId || (a.details && a.details.alertId === entityId))
      : store.auditLog;
    return items.slice(-limit).reverse();
  }
}

class PostgresRepository {
  constructor() {
    this.driver = 'postgres';
  }

  async _insertAudit(client, entry) {
    await client.query(
      `
      INSERT INTO audit_log (actor_user_id, actor_role, workstation_id, ip_address, request_id, action, entity_type, entity_id, from_state, to_state, details)
      VALUES ($1, $2, $3, $4::inet, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
        entry.actorUserId || null,
        entry.actorRole || 'system',
        entry.workstationId || null,
        entry.ipAddress || null,
        entry.requestId || null,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.fromState || null,
        entry.toState || null,
        JSON.stringify(entry.details || {})
      ]
    );
  }

  async getUserByEmail(email) {
    const res = await getPool().query(
      `SELECT u.*, r.name AS role_name FROM users u JOIN roles r ON u.role_id = r.id WHERE lower(u.email) = lower($1) LIMIT 1`,
      [email]
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      phone: row.phone,
      fullName: row.full_name,
      passwordHash: row.password_hash,
      role: row.role_name,
      workstationId: row.workstation_id,
      homeWilaya: row.home_wilaya,
      totpSecretEnc: row.totp_secret_enc,
      totpEnabled: row.totp_enabled,
      mfaRequired: row.mfa_required,
      isActive: row.is_active
    };
  }

  async getUserById(id) {
    const res = await getPool().query(
      `SELECT u.*, r.name AS role_name FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = $1 LIMIT 1`,
      [id]
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      phone: row.phone,
      fullName: row.full_name,
      passwordHash: row.password_hash,
      role: row.role_name,
      workstationId: row.workstation_id,
      homeWilaya: row.home_wilaya,
      totpSecretEnc: row.totp_secret_enc,
      totpEnabled: row.totp_enabled,
      mfaRequired: row.mfa_required,
      isActive: row.is_active
    };
  }

  async createUser(u) {
    const res = await getPool().query(
      `
      INSERT INTO users (email, phone, full_name, password_hash, role_id, workstation_id, home_wilaya, totp_secret_enc, totp_enabled, mfa_required, is_active)
      VALUES (lower($1), $2, $3, $4, (SELECT id FROM roles WHERE name = $5), $6, $7, $8, $9, $10, $11)
      RETURNING id
      `,
      [
        u.email,
        u.phone || null,
        u.fullName,
        u.passwordHash,
        u.role,
        u.workstationId || null,
        u.homeWilaya || null,
        u.totpSecretEnc || null,
        Boolean(u.totpEnabled),
        Boolean(u.mfaRequired),
        u.isActive !== false
      ]
    );
    return this.getUserById(res.rows[0].id);
  }

  async updateUserMfa(userId, { totpSecretEnc, totpEnabled }) {
    await getPool().query(
      `UPDATE users SET totp_secret_enc = COALESCE($2, totp_secret_enc), totp_enabled = COALESCE($3, totp_enabled), updated_at = now() WHERE id = $1`,
      [userId, totpSecretEnc ?? null, typeof totpEnabled === 'boolean' ? totpEnabled : null]
    );
    return this.getUserById(userId);
  }

  async storeRefreshToken({ userId, tokenHash, expiresAt, issuedIp }) {
    await getPool().query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, issued_ip) VALUES ($1, $2, $3, $4::inet)`,
      [userId, tokenHash, expiresAt, issuedIp || null]
    );
  }

  async consumeRefreshToken(tokenHash) {
    const res = await getPool().query(
      `UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() RETURNING *`,
      [tokenHash]
    );
    return res.rows[0] ? { userId: res.rows[0].user_id } : null;
  }

  async listWorkstations() {
    const res = await getPool().query(
      `SELECT id, code, name, wilaya_code, ip_allowlist, is_preapproved, approved_by, approved_at, is_active, created_at FROM workstations ORDER BY code`
    );
    return res.rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      wilayaCode: r.wilaya_code,
      ipAllowlist: r.ip_allowlist || [],
      isPreapproved: r.is_preapproved,
      approvedBy: r.approved_by,
      approvedAt: r.approved_at,
      isActive: r.is_active,
      createdAt: r.created_at
    }));
  }

  async getWorkstationById(id) {
    const res = await getPool().query(`SELECT * FROM workstations WHERE id = $1 LIMIT 1`, [id]);
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      wilayaCode: r.wilaya_code,
      ipAllowlist: r.ip_allowlist || [],
      secretHash: r.secret_hash,
      isPreapproved: r.is_preapproved,
      approvedBy: r.approved_by,
      approvedAt: r.approved_at,
      isActive: r.is_active
    };
  }

  async upsertWorkstation(ws, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `
        INSERT INTO workstations (id, code, name, wilaya_code, ip_allowlist, secret_hash, is_preapproved, approved_by, approved_at, is_active)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          wilaya_code = EXCLUDED.wilaya_code,
          ip_allowlist = EXCLUDED.ip_allowlist,
          secret_hash = EXCLUDED.secret_hash,
          is_preapproved = EXCLUDED.is_preapproved,
          is_active = EXCLUDED.is_active,
          updated_at = now()
        `,
        [
          ws.id,
          ws.code || ws.id,
          ws.name,
          ws.wilayaCode || '16',
          ws.ipAllowlist || [],
          ws.secretHash,
          Boolean(ws.isPreapproved),
          ws.approvedBy || null,
          ws.isPreapproved ? new Date().toISOString() : null,
          ws.isActive !== false
        ]
      );
      await this._insertAudit(client, {
        ...auditCtx,
        action: 'WORKSTATION_REGISTERED',
        entityType: 'workstation',
        entityId: ws.id,
        toState: ws.isPreapproved ? 'PREAPPROVED' : 'PENDING'
      });
      return {
        id: ws.id,
        code: ws.code || ws.id,
        name: ws.name,
        wilayaCode: ws.wilayaCode || '16',
        isPreapproved: Boolean(ws.isPreapproved),
        isActive: ws.isActive !== false
      };
    });
  }

  async setWorkstationApproval(id, { isPreapproved, isActive, approvedBy }, auditCtx = {}) {
    return withTransaction(async (client) => {
      const res = await client.query(
        `
        UPDATE workstations SET
          is_preapproved = COALESCE($2, is_preapproved),
          is_active = COALESCE($3, is_active),
          approved_by = CASE WHEN $2 = TRUE THEN $4 ELSE approved_by END,
          approved_at = CASE WHEN $2 = TRUE THEN now() ELSE approved_at END,
          updated_at = now()
        WHERE id = $1 RETURNING id, code, name, wilaya_code, is_preapproved, is_active
        `,
        [id, typeof isPreapproved === 'boolean' ? isPreapproved : null, typeof isActive === 'boolean' ? isActive : null, approvedBy || null]
      );
      if (!res.rows[0]) return null;
      await this._insertAudit(client, {
        ...auditCtx,
        action: 'WORKSTATION_APPROVAL_CHANGED',
        entityType: 'workstation',
        entityId: id,
        toState: res.rows[0].is_preapproved ? 'PREAPPROVED' : 'REVOKED'
      });
      return res.rows[0];
    });
  }

  async _hydrateAlertRow(client, row) {
    const [sightingsRes, tracksRes, exitsRes, sectorsRes, rnRes] = await Promise.all([
      client.query(
        `SELECT id, reporter_device_id, reporter_phone, notes, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon, distance_from_center_km, inside_geofence, status, created_at FROM sightings WHERE alert_id = $1 ORDER BY created_at DESC`,
        [row.id]
      ),
      client.query(`SELECT id, team_name, color, road_source, points_json, created_at FROM tracks WHERE alert_id = $1 ORDER BY created_at ASC`, [row.id]),
      client.query(
        `SELECT exit_code, road_name, road_class, priority, direction, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon, ST_Y(out_location::geometry) AS out_lat, ST_X(out_location::geometry) AS out_lon, ST_AsGeoJSON(road_geometry)::json AS road_geom, secured, source FROM exits WHERE alert_id = $1 ORDER BY exit_code`,
        [row.id]
      ),
      client.query(`SELECT sector_code, terrain_override, cleared FROM sectors WHERE alert_id = $1`, [row.id]),
      client.query(`SELECT geojson FROM road_networks WHERE alert_id = $1 LIMIT 1`, [row.id])
    ]);

    const clearedSectors = sectorsRes.rows.filter((s) => s.cleared).map((s) => s.sector_code);
    const sectorOverrides = {};
    for (const s of sectorsRes.rows) {
      if (s.terrain_override) sectorOverrides[s.sector_code] = s.terrain_override;
    }
    const securedExits = exitsRes.rows.filter((e) => e.secured).map((e) => e.exit_code);

    return enrichAlertPayload({
      id: row.id,
      status: row.status,
      resolutionType: row.resolution_type,
      isDrill: row.is_drill,
      createdBy: row.created_by,
      approvedBy1: row.approved_by_1,
      approvedBy2: row.approved_by_2,
      childName: row.child_name,
      age: row.age,
      gender: row.gender,
      description: row.description,
      clothing: row.clothing,
      areaName: row.area_name,
      lastSeenTime: row.last_seen_time,
      contactPhone: row.contact_phone,
      urgency: row.urgency,
      photoDataUrl: row.photo_url || '',
      lat: Number(row.lat),
      lon: Number(row.lon),
      radiusKm: Number(row.radius_km),
      wilayaCode: row.wilaya_code,
      wilayaName: row.wilaya_name,
      partitionSource: row.partition_source,
      roadStats: row.road_stats,
      urbanSeeds: row.urban_seeds,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      clearedSectors,
      sectorOverrides,
      securedExits,
      exits: exitsRes.rows.map((e) => ({
        id: e.exit_code,
        roadName: e.road_name,
        roadClass: e.road_class,
        priority: e.priority,
        direction: e.direction,
        lat: Number(e.lat),
        lon: Number(e.lon),
        outLat: Number(e.out_lat),
        outLon: Number(e.out_lon),
        roadGeometry: e.road_geom?.coordinates || null,
        source: e.source
      })),
      roadNetworkGeoJSON: rnRes.rows[0]?.geojson || { type: 'FeatureCollection', features: [] },
      sightings: sightingsRes.rows.map((s) => ({
        id: s.id,
        reporterDeviceId: s.reporter_device_id,
        reporterPhone: s.reporter_phone,
        notes: s.notes,
        lat: Number(s.lat),
        lon: Number(s.lon),
        distanceFromCenterKm: Number(s.distance_from_center_km),
        insideGeofence: s.inside_geofence,
        status: s.status,
        createdAt: s.created_at
      })),
      tracks: tracksRes.rows.map((t) => ({
        id: t.id,
        teamName: t.team_name,
        color: t.color,
        roadSource: t.road_source,
        points: t.points_json || [],
        createdAt: t.created_at
      }))
    });
  }

  async _syncSectorsAndExits(client, alertId, alertObj) {
    const sectors = generateSearchSectors(alertObj.lat, alertObj.lon, alertObj.radiusKm, {
      urbanSeeds: alertObj.urbanSeeds,
      partitionSource: alertObj.partitionSource
    });
    await client.query(`DELETE FROM sectors WHERE alert_id = $1`, [alertId]);
    for (const sec of sectors) {
      const ring = sec.polygon.map(([lt, ln]) => [ln, lt]);
      if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
        ring.push(ring[0]);
      }
      await client.query(
        `
        INSERT INTO sectors (alert_id, sector_code, zone_name, geom, centroid, area_km2, terrain, priority, landmarks)
        VALUES ($1, $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326), ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, $7, $8, $9, $10)
        `,
        [alertId, sec.id, sec.zoneName, JSON.stringify({ type: 'Polygon', coordinates: [ring] }), sec.centerLon, sec.centerLat, sec.areaKm2, sec.terrain, sec.priority, JSON.stringify(sec.landmarks || [])]
      );
    }

    await client.query(`DELETE FROM exits WHERE alert_id = $1`, [alertId]);
    for (const ex of alertObj.exits || []) {
      const roadGeom = Array.isArray(ex.roadGeometry) && ex.roadGeometry.length >= 2
        ? JSON.stringify({ type: 'LineString', coordinates: ex.roadGeometry })
        : null;
      await client.query(
        `
        INSERT INTO exits (alert_id, exit_code, road_name, road_class, priority, direction, location, out_location, road_geometry, source)
        VALUES ($1, $2, $3, $4, $5, $6, ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, ST_SetSRID(ST_MakePoint($9, $10), 4326)::geography, CASE WHEN $11::text IS NOT NULL THEN ST_SetSRID(ST_GeomFromGeoJSON($11), 4326) ELSE NULL END, $12)
        `,
        [alertId, ex.id, ex.roadName, ex.roadClass || null, ex.priority || 'عالية', ex.direction || 'شمال', ex.lon, ex.lat, ex.outLon || ex.lon, ex.outLat || ex.lat, roadGeom, ex.source || 'osm_roads']
      );
    }

    if (alertObj.roadNetworkGeoJSON) {
      await client.query(
        `INSERT INTO road_networks (alert_id, geojson) VALUES ($1, $2) ON CONFLICT (alert_id) DO UPDATE SET geojson = EXCLUDED.geojson, updated_at = now()`,
        [alertId, JSON.stringify(alertObj.roadNetworkGeoJSON)]
      );
    }
  }

  async listAlerts({ includeNonActive = true } = {}) {
    const client = await getPool().connect();
    try {
      const sql = includeNonActive
        ? `SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts ORDER BY created_at DESC`
        : `SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE status IN ('ACTIVE','UPDATED') ORDER BY created_at DESC`;
      const res = await client.query(sql);
      const out = [];
      for (const row of res.rows) {
        out.push(await this._hydrateAlertRow(client, row));
      }
      return out;
    } finally {
      client.release();
    }
  }

  async getAlertById(id) {
    const client = await getPool().connect();
    try {
      const res = await client.query(
        `SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1 LIMIT 1`,
        [id]
      );
      if (!res.rows[0]) return null;
      return this._hydrateAlertRow(client, res.rows[0]);
    } finally {
      client.release();
    }
  }

  async createAlertDraft(alertObj, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `
        INSERT INTO alerts (
          id, status, is_drill, created_by, submitted_workstation_id,
          child_name, age, gender, description, clothing, area_name, last_seen_time,
          contact_phone, urgency, photo_url, epicenter, radius_km,
          wilaya_code, wilaya_name, partition_source, road_stats, urban_seeds
        ) VALUES (
          $1, 'DRAFT', $2, $3, $4,
          $5, $6, $7, $8, $9, $10, $11,
          $12, $13, $14, ST_SetSRID(ST_MakePoint($15, $16), 4326)::geography, $17,
          $18, $19, $20, $21, $22
        )
        `,
        [
          alertObj.id, Boolean(alertObj.isDrill), auditCtx.actorUserId || null, auditCtx.workstationId || null,
          alertObj.childName, alertObj.age, alertObj.gender, alertObj.description, alertObj.clothing, alertObj.areaName, alertObj.lastSeenTime,
          alertObj.contactPhone, alertObj.urgency, alertObj.photoDataUrl || null, alertObj.lon, alertObj.lat, alertObj.radiusKm,
          alertObj.wilayaCode, alertObj.wilayaName, alertObj.partitionSource,
          alertObj.roadStats ? JSON.stringify(alertObj.roadStats) : null,
          alertObj.urbanSeeds ? JSON.stringify(alertObj.urbanSeeds) : null
        ]
      );
      await this._syncSectorsAndExits(client, alertObj.id, alertObj);
      await client.query(
        `INSERT INTO alert_versions (alert_id, version_num, changed_by, change_reason, snapshot) VALUES ($1, 1, $2, 'Initial DRAFT creation', $3)`,
        [alertObj.id, auditCtx.actorUserId || null, JSON.stringify({ ...alertObj, status: 'DRAFT' })]
      );
      await this._insertAudit(client, {
        ...auditCtx,
        action: 'ALERT_DRAFT_CREATED',
        entityType: 'alert',
        entityId: alertObj.id,
        toState: 'DRAFT',
        details: { isDrill: Boolean(alertObj.isDrill), radiusKm: alertObj.radiusKm }
      });
      const res = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertObj.id]);
      return this._hydrateAlertRow(client, res.rows[0]);
    });
  }

  async transitionAlertState(alertId, action, actor, options = {}) {
    return withTransaction(async (client) => {
      const curRes = await client.query(
        `SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1 FOR UPDATE`,
        [alertId]
      );
      if (!curRes.rows[0]) return null;
      const r = curRes.rows[0];
      const current = {
        id: r.id,
        status: r.status,
        isDrill: r.is_drill,
        approvedBy1: r.approved_by_1,
        approvedWorkstation1: r.approved_workstation_1,
        approvedBy2: r.approved_by_2,
        approvedWorkstation2: r.approved_workstation_2
      };
      const transition = evaluateTransition(current, action, actor, options);
      const u = transition.updates;

      await client.query(
        `
        UPDATE alerts SET
          status = COALESCE($2, status),
          resolution_type = COALESCE($3, resolution_type),
          submitted_workstation_id = COALESCE($4, submitted_workstation_id),
          approved_by_1 = COALESCE($5, approved_by_1),
          approved_workstation_1 = COALESCE($6, approved_workstation_1),
          approved_by_2 = COALESCE($7, approved_by_2),
          approved_workstation_2 = COALESCE($8, approved_workstation_2),
          activated_at = COALESCE($9, activated_at),
          resolved_at = COALESCE($10, resolved_at),
          updated_at = now()
        WHERE id = $1
        `,
        [
          alertId, u.status || null, u.resolutionType || null, u.submittedWorkstationId || null,
          u.approvedBy1 || null, u.approvedWorkstation1 || null,
          u.approvedBy2 || null, u.approvedWorkstation2 || null,
          u.activatedAt || null, u.resolvedAt || null
        ]
      );
      const vRes = await client.query(`SELECT COALESCE(MAX(version_num), 0) + 1 AS next_v FROM alert_versions WHERE alert_id = $1`, [alertId]);
      await client.query(
        `INSERT INTO alert_versions (alert_id, version_num, changed_by, change_reason, snapshot) VALUES ($1, $2, $3, $4, $5)`,
        [alertId, vRes.rows[0].next_v, actor?.id || null, `${action}`, JSON.stringify(u)]
      );
      await this._insertAudit(client, {
        actorUserId: actor?.id || null,
        actorRole: actor?.role || 'system',
        workstationId: options.workstationId || null,
        ipAddress: options.ipAddress || null,
        requestId: options.requestId || null,
        action,
        entityType: 'alert',
        entityId: alertId,
        fromState: transition.fromState,
        toState: transition.toState,
        details: { approvedBy1: u.approvedBy1 || r.approved_by_1, approvedBy2: u.approvedBy2 || r.approved_by_2 }
      });

      const updated = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return { alert: await this._hydrateAlertRow(client, updated.rows[0]), transition };
    });
  }

  async updateAlertFields(alertId, patchFields, { reason, auditCtx = {} } = {}) {
    return withTransaction(async (client) => {
      const curRes = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1 FOR UPDATE`, [alertId]);
      if (!curRes.rows[0]) return null;
      const cur = curRes.rows[0];
      const nextStatus = patchFields.status || ((cur.status === 'ACTIVE' || cur.status === 'UPDATED') ? 'UPDATED' : cur.status);
      const lat = patchFields.lat ?? Number(cur.lat);
      const lon = patchFields.lon ?? Number(cur.lon);
      const radiusKm = patchFields.radiusKm ?? Number(cur.radius_km);

      await client.query(
        `
        UPDATE alerts SET
          status = $2,
          area_name = COALESCE($3, area_name),
          clothing = COALESCE($4, clothing),
          description = COALESCE($5, description),
          contact_phone = COALESCE($6, contact_phone),
          urgency = COALESCE($7, urgency),
          epicenter = ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography,
          radius_km = $10,
          wilaya_code = COALESCE($11, wilaya_code),
          wilaya_name = COALESCE($12, wilaya_name),
          partition_source = COALESCE($13, partition_source),
          road_stats = COALESCE($14, road_stats),
          urban_seeds = COALESCE($15, urban_seeds),
          updated_at = now()
        WHERE id = $1
        `,
        [
          alertId, nextStatus,
          patchFields.areaName || null, patchFields.clothing || null, patchFields.description || null,
          patchFields.contactPhone || null, patchFields.urgency || null,
          lon, lat, radiusKm,
          patchFields.wilayaCode || null, patchFields.wilayaName || null,
          patchFields.partitionSource || null,
          patchFields.roadStats ? JSON.stringify(patchFields.roadStats) : null,
          patchFields.urbanSeeds ? JSON.stringify(patchFields.urbanSeeds) : null
        ]
      );
      if (patchFields.urbanSeeds || patchFields.exits) {
        await this._syncSectorsAndExits(client, alertId, {
          lat,
          lon,
          radiusKm,
          urbanSeeds: patchFields.urbanSeeds,
          partitionSource: patchFields.partitionSource,
          exits: patchFields.exits,
          roadNetworkGeoJSON: patchFields.roadNetworkGeoJSON
        });
      }
      const vRes = await client.query(`SELECT COALESCE(MAX(version_num), 0) + 1 AS next_v FROM alert_versions WHERE alert_id = $1`, [alertId]);
      await client.query(
        `INSERT INTO alert_versions (alert_id, version_num, changed_by, change_reason, snapshot) VALUES ($1, $2, $3, $4, $5)`,
        [alertId, vRes.rows[0].next_v, auditCtx.actorUserId || null, reason || 'Operational update', JSON.stringify(patchFields)]
      );
      await this._insertAudit(client, {
        ...auditCtx,
        action: 'ALERT_UPDATED',
        entityType: 'alert',
        entityId: alertId,
        fromState: cur.status,
        toState: nextStatus,
        details: { reason: reason || 'update', radiusKm }
      });
      const updated = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return this._hydrateAlertRow(client, updated.rows[0]);
    });
  }

  async addSighting(alertId, sighting, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `INSERT INTO sightings (id, alert_id, reporter_user_id, reporter_device_id, reporter_phone, notes, location, distance_from_center_km, inside_geofence, status) VALUES ($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,$10,$11)`,
        [sighting.id, alertId, auditCtx.actorUserId || null, sighting.reporterDeviceId, sighting.reporterPhone, sighting.notes, sighting.lon, sighting.lat, sighting.distanceFromCenterKm, sighting.insideGeofence, sighting.status]
      );
      await this._insertAudit(client, { ...auditCtx, action: 'SIGHTING_REPORTED', entityType: 'sighting', entityId: sighting.id, details: { alertId } });
      const res = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return { sighting, alert: await this._hydrateAlertRow(client, res.rows[0]) };
    });
  }

  async updateSightingStatus(alertId, sightingId, status, auditCtx = {}) {
    return withTransaction(async (client) => {
      const res = await client.query(
        `UPDATE sightings SET status = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1 AND alert_id = $2 RETURNING *`,
        [sightingId, alertId, status, auditCtx.actorUserId || null]
      );
      if (!res.rows[0]) return null;
      await this._insertAudit(client, { ...auditCtx, action: 'SIGHTING_REVIEWED', entityType: 'sighting', entityId: sightingId, toState: status, details: { alertId } });
      const al = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return { sighting: res.rows[0], alert: await this._hydrateAlertRow(client, al.rows[0]) };
    });
  }

  async upsertTrack(alertId, trackData, auditCtx = {}) {
    return withTransaction(async (client) => {
      let track;
      if (trackData.trackId) {
        const cur = await client.query(`SELECT * FROM tracks WHERE id = $1 AND alert_id = $2`, [trackData.trackId, alertId]);
        if (cur.rows[0]) {
          const merged = [...(cur.rows[0].points_json || []), ...trackData.points];
          const geom = merged.length >= 2 ? JSON.stringify({ type: 'LineString', coordinates: merged.map((p) => [p.lon, p.lat]) }) : null;
          await client.query(
            `UPDATE tracks SET points_json = $2, geom = CASE WHEN $3::text IS NOT NULL THEN ST_SetSRID(ST_GeomFromGeoJSON($3),4326) ELSE geom END, road_source = COALESCE($4, road_source), updated_at = now() WHERE id = $1`,
            [trackData.trackId, JSON.stringify(merged), geom, trackData.roadSource || null]
          );
          track = { ...cur.rows[0], points: merged };
        }
      }
      if (!track) {
        const nt = trackData.newTrack;
        const geom = nt.points.length >= 2 ? JSON.stringify({ type: 'LineString', coordinates: nt.points.map((p) => [p.lon, p.lat]) }) : null;
        await client.query(
          `INSERT INTO tracks (id, alert_id, team_name, color, road_source, created_by, geom, points_json) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::text IS NOT NULL THEN ST_SetSRID(ST_GeomFromGeoJSON($7),4326) ELSE NULL END, $8)`,
          [nt.id, alertId, nt.teamName, nt.color, nt.roadSource, auditCtx.actorUserId || null, geom, JSON.stringify(nt.points)]
        );
        track = nt;
      }
      await this._insertAudit(client, { ...auditCtx, action: 'TRACK_RECORDED', entityType: 'track', entityId: track.id, details: { alertId } });
      const al = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return { track, alert: await this._hydrateAlertRow(client, al.rows[0]) };
    });
  }

  async clearAlertTracks(alertId, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(`DELETE FROM tracks WHERE alert_id = $1`, [alertId]);
      await client.query(`UPDATE sectors SET cleared = FALSE, cleared_by = NULL, cleared_at = NULL WHERE alert_id = $1`, [alertId]);
      await this._insertAudit(client, { ...auditCtx, action: 'TRACKS_CLEARED', entityType: 'alert', entityId: alertId });
      const al = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return al.rows[0] ? this._hydrateAlertRow(client, al.rows[0]) : null;
    });
  }

  async updateSector(alertId, sectorId, { cleared, terrain }, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `UPDATE sectors SET cleared = COALESCE($3, cleared), cleared_by = CASE WHEN $3 = TRUE THEN $5 ELSE cleared_by END, cleared_at = CASE WHEN $3 = TRUE THEN now() ELSE cleared_at END, terrain_override = COALESCE($4, terrain_override) WHERE alert_id = $1 AND sector_code = $2`,
        [alertId, sectorId, typeof cleared === 'boolean' ? cleared : null, terrain || null, auditCtx.actorUserId || null]
      );
      await this._insertAudit(client, { ...auditCtx, action: 'SECTOR_UPDATED', entityType: 'sector', entityId: `${alertId}:${sectorId}`, details: { cleared, terrain } });
      const al = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return al.rows[0] ? this._hydrateAlertRow(client, al.rows[0]) : null;
    });
  }

  async toggleExit(alertId, exitId, secured, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `UPDATE exits SET secured = $3, secured_by = $4, secured_at = CASE WHEN $3 THEN now() ELSE NULL END WHERE alert_id = $1 AND exit_code = $2`,
        [alertId, exitId, Boolean(secured), auditCtx.actorUserId || null]
      );
      await this._insertAudit(client, { ...auditCtx, action: secured ? 'EXIT_SECURED' : 'EXIT_REOPENED', entityType: 'exit', entityId: `${alertId}:${exitId}` });
      const al = await client.query(`SELECT *, ST_Y(epicenter::geometry) AS lat, ST_X(epicenter::geometry) AS lon FROM alerts WHERE id = $1`, [alertId]);
      return al.rows[0] ? this._hydrateAlertRow(client, al.rows[0]) : null;
    });
  }

  async listVolunteers() {
    const res = await getPool().query(`SELECT *, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM volunteers ORDER BY created_at DESC`);
    return res.rows.map((v) => ({
      id: v.id,
      deviceId: v.device_id,
      name: v.name,
      contact: v.contact,
      role: v.role,
      areaLabel: v.area_label,
      lat: Number(v.lat),
      lon: Number(v.lon),
      gpsSource: v.gps_source,
      active: v.active,
      consentAccepted: v.consent_accepted,
      createdAt: v.created_at
    }));
  }

  async getVolunteerById(id) {
    const res = await getPool().query(`SELECT *, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM volunteers WHERE id = $1 LIMIT 1`, [id]);
    const v = res.rows[0];
    if (!v) return null;
    return { id: v.id, deviceId: v.device_id, name: v.name, contact: v.contact, role: v.role, areaLabel: v.area_label, lat: Number(v.lat), lon: Number(v.lon), active: v.active };
  }

  async createVolunteer(volunteer, device, auditCtx = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `INSERT INTO devices (id, label, kind, role, last_location, last_seen_at, home_wilaya, armed, gps_source) VALUES ($1,$2,'volunteer',$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,now(),$6,TRUE,$7)`,
        [device.id, device.label, device.role, device.lon, device.lat, device.homeWilaya || '16', device.gpsSource]
      );
      await client.query(
        `INSERT INTO volunteers (id, device_id, name, contact, role, area_label, location, gps_source, active, consent_accepted) VALUES ($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,$9,TRUE,TRUE)`,
        [volunteer.id, volunteer.deviceId, volunteer.name, volunteer.contact, volunteer.role, volunteer.areaLabel, volunteer.lon, volunteer.lat, volunteer.gpsSource]
      );
      await this._insertAudit(client, { ...auditCtx, action: 'VOLUNTEER_REGISTERED', entityType: 'volunteer', entityId: volunteer.id });
    });
    return { volunteer, volunteers: await this.listVolunteers(), devices: await this.listDevices() };
  }

  async updateVolunteer(id, patch, auditCtx = {}) {
    return withTransaction(async (client) => {
      const cur = await client.query(`SELECT * FROM volunteers WHERE id = $1`, [id]);
      if (!cur.rows[0]) return null;
      await client.query(
        `UPDATE volunteers SET active = COALESCE($2, active), location = CASE WHEN $3::double precision IS NOT NULL THEN ST_SetSRID(ST_MakePoint($4,$3),4326)::geography ELSE location END, area_label = COALESCE($5, area_label), gps_source = COALESCE($6, gps_source) WHERE id = $1`,
        [id, typeof patch.active === 'boolean' ? patch.active : null, patch.lat ?? null, patch.lon ?? null, patch.areaLabel || null, patch.gpsSource || null]
      );
      await client.query(
        `UPDATE devices SET armed = COALESCE($2, armed), last_location = CASE WHEN $3::double precision IS NOT NULL THEN ST_SetSRID(ST_MakePoint($4,$3),4326)::geography ELSE last_location END, last_seen_at = now(), updated_at = now() WHERE id = $1`,
        [cur.rows[0].device_id, typeof patch.active === 'boolean' ? patch.active : null, patch.lat ?? null, patch.lon ?? null]
      );
      await this._insertAudit(client, { ...auditCtx, action: 'VOLUNTEER_UPDATED', entityType: 'volunteer', entityId: id, details: patch });
    });
    return { volunteer: await this.getVolunteerById(id), volunteers: await this.listVolunteers(), devices: await this.listDevices() };
  }

  async deleteVolunteer(id, auditCtx = {}) {
    const deleted = await withTransaction(async (client) => {
      const res = await client.query(`DELETE FROM volunteers WHERE id = $1 RETURNING device_id`, [id]);
      if (!res.rows[0]) return null;
      await client.query(`DELETE FROM devices WHERE id = $1`, [res.rows[0].device_id]);
      await this._insertAudit(client, { ...auditCtx, action: 'VOLUNTEER_OPTED_OUT', entityType: 'volunteer', entityId: id });
      return id;
    });
    if (!deleted) return null;
    return { removedId: deleted, volunteers: await this.listVolunteers(), devices: await this.listDevices() };
  }

  async listVolunteerRequests({ alertId, volunteerId } = {}) {
    const conds = [];
    const vals = [];
    if (alertId) { vals.push(alertId); conds.push(`r.alert_id = $${vals.length}`); }
    if (volunteerId) { vals.push(volunteerId); conds.push(`r.volunteer_id = $${vals.length}`); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const res = await getPool().query(
      `SELECT r.*, v.name AS volunteer_name, v.contact AS volunteer_contact, v.device_id FROM volunteer_participation_requests r JOIN volunteers v ON r.volunteer_id = v.id ${where} ORDER BY r.created_at DESC`,
      vals
    );
    return res.rows.map((r) => ({
      id: r.id,
      alertId: r.alert_id,
      volunteerId: r.volunteer_id,
      volunteerName: r.volunteer_name,
      volunteerContact: r.volunteer_contact,
      deviceId: r.device_id,
      requestedBy: r.requested_by,
      requestedWorkstationId: r.requested_workstation_id,
      sectorCode: r.sector_code,
      message: r.message,
      status: r.status,
      responseNote: r.response_note,
      respondedAt: r.responded_at,
      createdAt: r.created_at
    }));
  }

  async requestVolunteerParticipation(reqObj, auditCtx = {}) {
    return withTransaction(async (client) => {
      const id = reqObj.id || `VREQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const res = await client.query(
        `
        INSERT INTO volunteer_participation_requests (id, alert_id, volunteer_id, requested_by, requested_workstation_id, sector_code, message, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
        ON CONFLICT (alert_id, volunteer_id) DO UPDATE SET
          status = 'pending',
          sector_code = EXCLUDED.sector_code,
          message = EXCLUDED.message,
          responded_at = NULL
        RETURNING *
        `,
        [id, reqObj.alertId, reqObj.volunteerId, reqObj.requestedBy || null, reqObj.workstationId || null, reqObj.sectorCode || null, reqObj.message || 'طلب مشاركة في البحث الميداني']
      );
      await this._insertAudit(client, {
        ...auditCtx,
        action: 'VOLUNTEER_PARTICIPATION_REQUESTED',
        entityType: 'volunteer_request',
        entityId: res.rows[0].id,
        toState: 'pending',
        details: { alertId: reqObj.alertId, volunteerId: reqObj.volunteerId }
      });
      const list = await this.listVolunteerRequests({ alertId: reqObj.alertId, volunteerId: reqObj.volunteerId });
      return list[0];
    });
  }

  async respondToVolunteerRequest(requestId, { status, responseNote }, auditCtx = {}) {
    return withTransaction(async (client) => {
      const cur = await client.query(`SELECT * FROM volunteer_participation_requests WHERE id = $1`, [requestId]);
      if (!cur.rows[0]) return null;
      await client.query(
        `UPDATE volunteer_participation_requests SET status = $2, response_note = $3, responded_at = now() WHERE id = $1`,
        [requestId, status, responseNote || null]
      );
      await this._insertAudit(client, {
        ...auditCtx,
        action: status === 'approved' ? 'VOLUNTEER_PARTICIPATION_APPROVED' : 'VOLUNTEER_PARTICIPATION_DECLINED',
        entityType: 'volunteer_request',
        entityId: requestId,
        fromState: cur.rows[0].status,
        toState: status
      });
      const res = await client.query(`SELECT r.*, v.name AS volunteer_name, v.contact AS volunteer_contact, v.device_id FROM volunteer_participation_requests r JOIN volunteers v ON r.volunteer_id = v.id WHERE r.id = $1`, [requestId]);
      const r = res.rows[0];
      return {
        id: r.id,
        alertId: r.alert_id,
        volunteerId: r.volunteer_id,
        volunteerName: r.volunteer_name,
        volunteerContact: r.volunteer_contact,
        deviceId: r.device_id,
        sectorCode: r.sector_code,
        message: r.message,
        status: r.status,
        responseNote: r.response_note,
        respondedAt: r.responded_at,
        createdAt: r.created_at
      };
    });
  }

  async listDevices() {
    const res = await getPool().query(`SELECT *, ST_Y(last_location::geometry) AS lat, ST_X(last_location::geometry) AS lon FROM devices`);
    return res.rows.map((d) => ({
      id: d.id,
      label: d.label,
      kind: d.kind,
      role: d.role,
      lat: Number(d.lat),
      lon: Number(d.lon),
      homeWilaya: d.home_wilaya,
      armed: d.armed,
      gpsSource: d.gps_source,
      lastLocationAt: d.last_seen_at
    }));
  }

  async upsertDeviceLocation({ deviceId, lat, lon, gpsSource, label, homeWilaya }) {
    const wilaya = homeWilaya || findNearestWilaya(lat, lon).code;
    await withTransaction(async (client) => {
      await client.query(
        `
        INSERT INTO devices (id, label, kind, last_location, last_seen_at, home_wilaya, armed, gps_source)
        VALUES ($1, $2, 'citizen', ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, now(), $5, TRUE, $6)
        ON CONFLICT (id) DO UPDATE SET
          last_location = EXCLUDED.last_location,
          last_seen_at = now(),
          gps_source = COALESCE($6, devices.gps_source),
          label = COALESCE($2, devices.label),
          updated_at = now()
        `,
        [deviceId, label || `هاتف (${deviceId})`, lon, lat, wilaya, gpsSource || 'manual']
      );
      await client.query(
        `UPDATE volunteers SET location = ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, gps_source = COALESCE($4, gps_source) WHERE device_id = $1`,
        [deviceId, lon, lat, gpsSource || null]
      );
    });
    const devices = await this.listDevices();
    const volunteers = await this.listVolunteers();
    const device = devices.find((d) => d.id === deviceId);
    const linkedVol = volunteers.find((v) => v.deviceId === deviceId) || null;
    return { device, linkedVol, devices, volunteers };
  }

  async listDeliveryReceipts(alertId) {
    const res = await getPool().query(`SELECT * FROM delivery_receipts WHERE alert_id = $1`, [alertId]);
    return res.rows.map((r) => ({
      id: r.id,
      alertId: r.alert_id,
      deviceId: r.device_id,
      channel: r.channel,
      status: r.status,
      isDrill: r.is_drill,
      providerRef: r.provider_ref,
      sentAt: r.sent_at,
      deliveredAt: r.delivered_at,
      seenAt: r.seen_at
    }));
  }

  /**
   * Indexed PostGIS ST_DWithin spatial query replacing O(n) JS device loops.
   */
  async findDevicesNear(lat, lon, radiusKm) {
    const radiusMeters = Number(radiusKm) * 1000;
    const res = await getPool().query(
      `
      SELECT id, label, kind, role, home_wilaya, armed, gps_source, last_seen_at,
        ST_Y(last_location::geometry) AS lat,
        ST_X(last_location::geometry) AS lon,
        ROUND((ST_Distance(last_location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) / 1000.0)::numeric, 2) AS distance_km
      FROM devices
      WHERE armed = TRUE
        AND last_location IS NOT NULL
        AND ST_DWithin(last_location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
      ORDER BY distance_km ASC
      `,
      [lon, lat, radiusMeters]
    );
    return res.rows.map((d) => ({
      id: d.id,
      label: d.label,
      kind: d.kind,
      role: d.role,
      homeWilaya: d.home_wilaya,
      armed: d.armed,
      gpsSource: d.gps_source,
      lastLocationAt: d.last_seen_at,
      lat: Number(d.lat),
      lon: Number(d.lon),
      distanceKm: Number(d.distance_km)
    }));
  }

  async recordDeliveryReceipt({ alertId, deviceId, channel, status, isDrill, providerRef }) {
    assertChannelAllowedForAlert({ id: alertId, isDrill }, channel);
    const res = await getPool().query(
      `
      INSERT INTO delivery_receipts (alert_id, device_id, channel, status, is_drill, provider_ref, sent_at, delivered_at, seen_at)
      VALUES (
        $1,$2,$3,$4,$5,$6,now(),
        CASE WHEN $4 = 'delivered' THEN now() ELSE NULL END,
        CASE WHEN $4 = 'seen' THEN now() ELSE NULL END
      )
      ON CONFLICT (alert_id, device_id, channel) DO UPDATE SET
        status = EXCLUDED.status,
        delivered_at = COALESCE(delivery_receipts.delivered_at, EXCLUDED.delivered_at),
        seen_at = COALESCE(delivery_receipts.seen_at, EXCLUDED.seen_at)
      RETURNING *
      `,
      [alertId, deviceId, channel, status, Boolean(isDrill), providerRef || null]
    );
    return res.rows[0];
  }

  async recordAudit(entry) {
    await withTransaction(async (client) => {
      await this._insertAudit(client, entry);
    });
  }

  async listAuditLogs({ entityId, limit = 100 } = {}) {
    const res = entityId
      ? await getPool().query(
          `SELECT * FROM audit_log WHERE entity_id = $1 OR details->>'alertId' = $1 ORDER BY created_at DESC LIMIT $2`,
          [entityId, limit]
        )
      : await getPool().query(`SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1`, [limit]);
    return res.rows;
  }
}

module.exports = {
  JsonRepository,
  PostgresRepository,
  enrichAlertPayload
};
