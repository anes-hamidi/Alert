/**
 * One-time idempotent import script: migrates data/store.json into PostgreSQL + PostGIS.
 * Run: DATABASE_URL=... node scripts/import-store-json.js
 */

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../lib/config');
const { createPool, withTransaction, closePool } = require('../db/postgres');
const { generateSearchSectors } = require('../lib/geofence');
const { findNearestWilaya } = require('../lib/algeriaGeo');

async function importStoreJson({
  storePath = path.join(__dirname, '..', 'data', 'store.json'),
  databaseUrl
} = {}) {
  if (!fs.existsSync(storePath)) {
    throw new Error(`store.json not found at ${storePath}`);
  }
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const alerts = Array.isArray(raw.alerts) ? raw.alerts : [];
  const devices = Array.isArray(raw.devices) ? raw.devices : [];
  const volunteers = Array.isArray(raw.volunteers) ? raw.volunteers : [];

  createPool(databaseUrl);

  const summary = {
    devicesImported: 0,
    volunteersImported: 0,
    alertsImported: 0,
    sectorsImported: 0,
    exitsImported: 0,
    sightingsImported: 0,
    tracksImported: 0
  };

  try {
    await withTransaction(async (client) => {
      // Ensure a system migration user exists for legacy imported records if needed
      const migRoleRes = await client.query(`SELECT id FROM roles WHERE name = 'admin' LIMIT 1`);
      const adminRoleId = migRoleRes.rows[0].id;

      // Import devices
      for (const dev of devices) {
        const wilaya = Number.isFinite(Number(dev.lat)) && Number.isFinite(Number(dev.lon))
          ? findNearestWilaya(Number(dev.lat), Number(dev.lon)).code
          : '16';
        await client.query(
          `
          INSERT INTO devices (id, label, kind, role, last_location, last_seen_at, home_wilaya, armed, gps_source)
          VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7, $8, $9, $10
          )
          ON CONFLICT (id) DO UPDATE SET
            label = EXCLUDED.label,
            last_location = EXCLUDED.last_location,
            armed = EXCLUDED.armed,
            updated_at = now()
          `,
          [
            dev.id,
            dev.label || dev.id,
            ['citizen', 'responder', 'volunteer'].includes(dev.kind) ? dev.kind : 'citizen',
            dev.role || null,
            Number(dev.lon) || 3.0588,
            Number(dev.lat) || 36.7538,
            dev.lastLocationAt || new Date().toISOString(),
            dev.homeWilaya || wilaya,
            dev.armed !== false,
            dev.gpsSource || 'manual'
          ]
        );
        summary.devicesImported += 1;
      }

      // Import volunteers
      for (const vol of volunteers) {
        await client.query(
          `
          INSERT INTO volunteers (id, device_id, name, contact, role, area_label, location, gps_source, active, consent_accepted, created_at)
          VALUES (
            $1, $2, $3, $4, $5, $6,
            ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography,
            $9, $10, $11, $12
          )
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            active = EXCLUDED.active,
            location = EXCLUDED.location
          `,
          [
            vol.id,
            vol.deviceId,
            vol.name,
            vol.contact,
            ['resident', 'search_volunteer', 'partner_org'].includes(vol.role) ? vol.role : 'resident',
            vol.areaLabel || 'غير محدد',
            Number(vol.lon) || 3.0588,
            Number(vol.lat) || 36.7538,
            vol.gpsSource || 'manual',
            vol.active !== false,
            vol.consentAccepted !== false,
            vol.createdAt || new Date().toISOString()
          ]
        );
        summary.volunteersImported += 1;
      }

      // Create two distinct migration approver service accounts only if legacy non-drill ACTIVE alerts exist
      let migApprover1 = null;
      let migApprover2 = null;
      if (alerts.some((a) => !a.isDrill)) {
        const u1 = await client.query(
          `INSERT INTO users (email, full_name, password_hash, role_id, is_active)
           VALUES ('legacy-import-1@system.local', 'Legacy Migration Approver 1', 'DISABLED_ACCOUNT', $1, FALSE)
           ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
          [adminRoleId]
        );
        const u2 = await client.query(
          `INSERT INTO users (email, full_name, password_hash, role_id, is_active)
           VALUES ('legacy-import-2@system.local', 'Legacy Migration Approver 2', 'DISABLED_ACCOUNT', $1, FALSE)
           ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
          [adminRoleId]
        );
        migApprover1 = u1.rows[0].id;
        migApprover2 = u2.rows[0].id;
      }

      // Import alerts
      for (const a of alerts) {
        const wilaya = findNearestWilaya(Number(a.lat), Number(a.lon));
        const isResolved = a.status === 'FOUND_SAFE' || a.status === 'CANCELLED' || a.status === 'EXPIRED';
        const normStatus = isResolved ? 'RESOLVED' : 'ACTIVE';
        const resType = isResolved ? a.status : null;
        const isDrill = Boolean(a.isDrill);

        await client.query(
          `
          INSERT INTO alerts (
            id, status, resolution_type, is_drill,
            approved_by_1, approved_by_2,
            child_name, age, gender, description, clothing, area_name, last_seen_time,
            contact_phone, urgency, photo_url, epicenter, radius_km,
            wilaya_code, wilaya_name, partition_source, road_stats, urban_seeds,
            activated_at, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4,
            $5, $6,
            $7, $8, $9, $10, $11, $12, $13,
            $14, $15, $16,
            ST_SetSRID(ST_MakePoint($17, $18), 4326)::geography,
            $19, $20, $21, $22, $23, $24,
            $25, $26, $27
          )
          ON CONFLICT (id) DO NOTHING
          `,
          [
            a.id,
            normStatus,
            resType,
            isDrill,
            isDrill ? null : migApprover1,
            isDrill ? null : migApprover2,
            a.childName || 'طفل مفقود',
            Math.max(0, Math.min(18, Number(a.age) || 7)),
            a.gender === 'female' ? 'female' : 'male',
            a.description || 'لا توجد أوصاف إضافية',
            a.clothing || 'غير محدد',
            a.areaName || 'غير محدد',
            a.lastSeenTime || null,
            a.contactPhone || '104',
            a.urgency === 'HIGH' ? 'HIGH' : 'CRITICAL',
            a.photoDataUrl || null,
            Number(a.lon),
            Number(a.lat),
            Math.max(0.5, Math.min(50, Number(a.radiusKm) || 5)),
            a.wilayaCode || wilaya.code,
            a.wilayaName || wilaya.name,
            a.partitionSource || 'urban_arterial',
            a.roadStats ? JSON.stringify(a.roadStats) : null,
            a.urbanSeeds ? JSON.stringify(a.urbanSeeds) : null,
            a.createdAt || new Date().toISOString(),
            a.createdAt || new Date().toISOString(),
            a.updatedAt || new Date().toISOString()
          ]
        );
        summary.alertsImported += 1;

        // Sectors
        const sectors = generateSearchSectors(a.lat, a.lon, a.radiusKm, {
          urbanSeeds: a.urbanSeeds,
          partitionSource: a.partitionSource,
          overrides: a.sectorOverrides || {}
        });
        const clearedSet = new Set(Array.isArray(a.clearedSectors) ? a.clearedSectors : []);
        for (const sec of sectors) {
          const ring = sec.polygon.map(([lt, ln]) => [ln, lt]);
          if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
            ring.push(ring[0]);
          }
          const geojson = JSON.stringify({ type: 'Polygon', coordinates: [ring] });
          await client.query(
            `
            INSERT INTO sectors (alert_id, sector_code, zone_name, geom, centroid, area_km2, terrain, priority, landmarks, cleared)
            VALUES (
              $1, $2, $3,
              ST_SetSRID(ST_GeomFromGeoJSON($4), 4326),
              ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
              $7, $8, $9, $10, $11
            )
            ON CONFLICT (alert_id, sector_code) DO NOTHING
            `,
            [
              a.id,
              sec.id,
              sec.zoneName,
              geojson,
              sec.centerLon,
              sec.centerLat,
              sec.areaKm2,
              sec.terrain,
              sec.priority,
              JSON.stringify(sec.landmarks || []),
              clearedSet.has(sec.id)
            ]
          );
          summary.sectorsImported += 1;
        }

        // Exits
        const securedExits = new Set(Array.isArray(a.securedExits) ? a.securedExits : []);
        for (const ex of Array.isArray(a.exits) ? a.exits : []) {
          const roadGeom = Array.isArray(ex.roadGeometry) && ex.roadGeometry.length >= 2
            ? JSON.stringify({ type: 'LineString', coordinates: ex.roadGeometry })
            : null;
          await client.query(
            `
            INSERT INTO exits (alert_id, exit_code, road_name, road_class, priority, direction, location, out_location, road_geometry, secured, source)
            VALUES (
              $1, $2, $3, $4, $5, $6,
              ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography,
              ST_SetSRID(ST_MakePoint($9, $10), 4326)::geography,
              CASE WHEN $11::text IS NOT NULL THEN ST_SetSRID(ST_GeomFromGeoJSON($11), 4326) ELSE NULL END,
              $12, $13
            )
            ON CONFLICT (alert_id, exit_code) DO NOTHING
            `,
            [
              a.id,
              ex.id,
              ex.roadName,
              ex.roadClass || null,
              ex.priority || 'عالية',
              ex.direction || 'شمال',
              ex.lon,
              ex.lat,
              ex.outLon || ex.lon,
              ex.outLat || ex.lat,
              roadGeom,
              securedExits.has(ex.id),
              ex.source || 'legacy_import'
            ]
          );
          summary.exitsImported += 1;
        }

        // Road network GeoJSON
        if (a.roadNetworkGeoJSON) {
          await client.query(
            `INSERT INTO road_networks (alert_id, geojson) VALUES ($1, $2) ON CONFLICT (alert_id) DO NOTHING`,
            [a.id, JSON.stringify(a.roadNetworkGeoJSON)]
          );
        }

        // Sightings
        for (const s of Array.isArray(a.sightings) ? a.sightings : []) {
          await client.query(
            `
            INSERT INTO sightings (id, alert_id, reporter_device_id, reporter_phone, notes, location, distance_from_center_km, inside_geofence, status, created_at)
            VALUES (
              $1, $2, $3, $4, $5,
              ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography,
              $8, $9, $10, $11
            )
            ON CONFLICT (id) DO NOTHING
            `,
            [
              s.id,
              a.id,
              s.reporterDeviceId || null,
              s.reporterPhone || null,
              s.notes || 'مشاهدة',
              Number(s.lon),
              Number(s.lat),
              Number(s.distanceFromCenterKm) || 0,
              Boolean(s.insideGeofence),
              ['new', 'verified', 'dismissed'].includes(s.status) ? s.status : 'new',
              s.createdAt || new Date().toISOString()
            ]
          );
          summary.sightingsImported += 1;
        }

        // Tracks
        for (const tr of Array.isArray(a.tracks) ? a.tracks : []) {
          const pts = Array.isArray(tr.points) ? tr.points : [];
          const lineGeo = pts.length >= 2
            ? JSON.stringify({ type: 'LineString', coordinates: pts.map((p) => [Number(p.lon), Number(p.lat)]) })
            : null;
          await client.query(
            `
            INSERT INTO tracks (id, alert_id, team_name, color, road_source, geom, points_json, created_at)
            VALUES (
              $1, $2, $3, $4, $5,
              CASE WHEN $6::text IS NOT NULL THEN ST_SetSRID(ST_GeomFromGeoJSON($6), 4326) ELSE NULL END,
              $7, $8
            )
            ON CONFLICT (id) DO NOTHING
            `,
            [
              tr.id,
              a.id,
              tr.teamName || 'فريق بحث',
              tr.color || '#22d3ee',
              tr.roadSource || 'direct_gps',
              lineGeo,
              JSON.stringify(pts),
              tr.createdAt || new Date().toISOString()
            ]
          );
          summary.tracksImported += 1;
        }

        await client.query(
          `
          INSERT INTO audit_log (actor_role, action, entity_type, entity_id, from_state, to_state, details)
          VALUES ('system_migration', 'LEGACY_STORE_IMPORT', 'alert', $1, NULL, $2, $3)
          `,
          [a.id, normStatus, JSON.stringify({ source: 'store.json', isDrill })]
        );
      }
    });
  } finally {
    await closePool();
  }

  return summary;
}

if (require.main === module) {
  const cfg = loadConfig();
  importStoreJson({ databaseUrl: cfg.databaseUrl })
    .then((summary) => {
      console.log('Import complete:', JSON.stringify(summary));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Import failed:', err.message);
      process.exit(1);
    });
}

module.exports = { importStoreJson };
