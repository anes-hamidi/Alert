/* eslint-disable camelcase */

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS postgis;

    CREATE TABLE IF NOT EXISTS roles (
      id SMALLSERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL CHECK (name IN (
        'admin',
        'authority_operator',
        'authority_approver',
        'family_reporter',
        'volunteer',
        'public'
      )),
      permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    INSERT INTO roles (name, permissions) VALUES
      ('admin', '["*"]'::jsonb),
      ('authority_operator', '["alerts:create","alerts:submit","alerts:update","alerts:repartition","sectors:manage","exits:manage","tracks:manage","sightings:review","volunteers:request","workstations:read","cap:read"]'::jsonb),
      ('authority_approver', '["alerts:read","alerts:approve","alerts:resolve","workstations:read","audit:read","cap:read"]'::jsonb),
      ('family_reporter', '["alerts:create_draft","alerts:read"]'::jsonb),
      ('volunteer', '["alerts:read","sightings:create","volunteers:respond","tracks:create","devices:location"]'::jsonb),
      ('public', '["alerts:read_active","sightings:create","devices:location"]'::jsonb)
    ON CONFLICT (name) DO NOTHING;

    CREATE TABLE IF NOT EXISTS workstations (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      wilaya_code VARCHAR(2) NOT NULL,
      ip_allowlist TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
      secret_hash TEXT NOT NULL,
      is_preapproved BOOLEAN NOT NULL DEFAULT FALSE,
      approved_by UUID,
      approved_at TIMESTAMPTZ,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role_id SMALLINT NOT NULL REFERENCES roles(id),
      workstation_id TEXT REFERENCES workstations(id) ON DELETE SET NULL,
      home_wilaya VARCHAR(2),
      totp_secret_enc TEXT,
      totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      mfa_required BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id);

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      issued_ip INET,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'citizen' CHECK (kind IN ('citizen','responder','volunteer')),
      role TEXT,
      last_location GEOGRAPHY(Point, 4326),
      last_seen_at TIMESTAMPTZ,
      home_wilaya VARCHAR(2),
      armed BOOLEAN NOT NULL DEFAULT TRUE,
      push_token TEXT,
      platform TEXT,
      gps_source TEXT NOT NULL DEFAULT 'manual',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_devices_last_location_gist ON devices USING GIST (last_location);
    CREATE INDEX IF NOT EXISTS idx_devices_home_wilaya ON devices(home_wilaya);

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('DRAFT','PENDING_APPROVAL','ACTIVE','UPDATED','RESOLVED')),
      resolution_type TEXT CHECK (resolution_type IN ('FOUND_SAFE','CANCELLED','EXPIRED') OR resolution_type IS NULL),
      is_drill BOOLEAN NOT NULL DEFAULT FALSE,
      created_by UUID REFERENCES users(id),
      submitted_workstation_id TEXT REFERENCES workstations(id),
      approved_by_1 UUID REFERENCES users(id),
      approved_workstation_1 TEXT REFERENCES workstations(id),
      approved_by_2 UUID REFERENCES users(id),
      approved_workstation_2 TEXT REFERENCES workstations(id),
      child_name TEXT NOT NULL,
      age SMALLINT NOT NULL CHECK (age BETWEEN 0 AND 18),
      gender TEXT NOT NULL CHECK (gender IN ('male','female')),
      description TEXT NOT NULL,
      clothing TEXT NOT NULL,
      area_name TEXT NOT NULL,
      last_seen_time TEXT,
      contact_phone TEXT NOT NULL,
      urgency TEXT NOT NULL CHECK (urgency IN ('CRITICAL','HIGH')),
      photo_url TEXT,
      epicenter GEOGRAPHY(Point, 4326) NOT NULL,
      radius_km NUMERIC(6,2) NOT NULL CHECK (radius_km >= 0.5 AND radius_km <= 50),
      wilaya_code VARCHAR(2) NOT NULL,
      wilaya_name TEXT NOT NULL,
      partition_source TEXT,
      road_stats JSONB,
      urban_seeds JSONB,
      activated_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      resolved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chk_non_drill_two_person_approval CHECK (
        is_drill = TRUE
        OR status IN ('DRAFT','PENDING_APPROVAL')
        OR (
          approved_by_1 IS NOT NULL
          AND approved_by_2 IS NOT NULL
          AND approved_by_1 <> approved_by_2
        )
      )
    );

    CREATE INDEX IF NOT EXISTS idx_alerts_epicenter_gist ON alerts USING GIST (epicenter);
    CREATE INDEX IF NOT EXISTS idx_alerts_status_drill ON alerts(status, is_drill);

    CREATE TABLE IF NOT EXISTS alert_versions (
      id BIGSERIAL PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      version_num INT NOT NULL,
      changed_by UUID REFERENCES users(id),
      change_reason TEXT,
      snapshot JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(alert_id, version_num)
    );

    CREATE TABLE IF NOT EXISTS sectors (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      sector_code TEXT NOT NULL,
      zone_name TEXT NOT NULL,
      geom GEOMETRY(Polygon, 4326) NOT NULL,
      centroid GEOGRAPHY(Point, 4326) NOT NULL,
      area_km2 NUMERIC(8,3) NOT NULL,
      terrain TEXT NOT NULL,
      terrain_override TEXT,
      priority TEXT NOT NULL,
      landmarks JSONB NOT NULL DEFAULT '[]'::jsonb,
      cleared BOOLEAN NOT NULL DEFAULT FALSE,
      cleared_by UUID REFERENCES users(id),
      cleared_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(alert_id, sector_code)
    );

    CREATE INDEX IF NOT EXISTS idx_sectors_geom_gist ON sectors USING GIST (geom);

    CREATE TABLE IF NOT EXISTS exits (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      exit_code TEXT NOT NULL,
      road_name TEXT NOT NULL,
      road_class TEXT,
      priority TEXT NOT NULL,
      direction TEXT NOT NULL,
      location GEOGRAPHY(Point, 4326) NOT NULL,
      out_location GEOGRAPHY(Point, 4326),
      road_geometry GEOMETRY(LineString, 4326),
      secured BOOLEAN NOT NULL DEFAULT FALSE,
      secured_by UUID REFERENCES users(id),
      secured_at TIMESTAMPTZ,
      source TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(alert_id, exit_code)
    );

    CREATE INDEX IF NOT EXISTS idx_exits_location_gist ON exits USING GIST (location);

    CREATE TABLE IF NOT EXISTS road_networks (
      alert_id TEXT PRIMARY KEY REFERENCES alerts(id) ON DELETE CASCADE,
      geojson JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS sightings (
      id TEXT PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      reporter_user_id UUID REFERENCES users(id),
      reporter_device_id TEXT,
      reporter_phone TEXT,
      notes TEXT NOT NULL,
      location GEOGRAPHY(Point, 4326) NOT NULL,
      distance_from_center_km NUMERIC(8,3),
      inside_geofence BOOLEAN NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','verified','dismissed')),
      reviewed_by UUID REFERENCES users(id),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_sightings_location_gist ON sightings USING GIST (location);
    CREATE INDEX IF NOT EXISTS idx_sightings_alert_id ON sightings(alert_id);

    CREATE TABLE IF NOT EXISTS tracks (
      id TEXT PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      team_name TEXT NOT NULL,
      color TEXT NOT NULL,
      road_source TEXT NOT NULL,
      created_by UUID REFERENCES users(id),
      geom GEOMETRY(LineString, 4326),
      points_json JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_tracks_geom_gist ON tracks USING GIST (geom);

    CREATE TABLE IF NOT EXISTS volunteers (
      id TEXT PRIMARY KEY,
      user_id UUID REFERENCES users(id),
      device_id TEXT UNIQUE NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      contact TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('resident','search_volunteer','partner_org')),
      area_label TEXT NOT NULL,
      location GEOGRAPHY(Point, 4326) NOT NULL,
      gps_source TEXT NOT NULL DEFAULT 'manual',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      consent_accepted BOOLEAN NOT NULL,
      consent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_volunteers_location_gist ON volunteers USING GIST (location);

    CREATE TABLE IF NOT EXISTS volunteer_participation_requests (
      id TEXT PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      volunteer_id TEXT NOT NULL REFERENCES volunteers(id) ON DELETE CASCADE,
      requested_by UUID REFERENCES users(id),
      requested_workstation_id TEXT REFERENCES workstations(id),
      sector_code TEXT,
      message TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','expired')),
      response_note TEXT,
      responded_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(alert_id, volunteer_id)
    );

    CREATE INDEX IF NOT EXISTS idx_vol_req_alert_status ON volunteer_participation_requests(alert_id, status);

    CREATE TABLE IF NOT EXISTS delivery_receipts (
      id BIGSERIAL PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK (channel IN ('sse','push','sms','cbc')),
      status TEXT NOT NULL CHECK (status IN ('queued','sent','delivered','seen','failed')),
      is_drill BOOLEAN NOT NULL DEFAULT FALSE,
      provider_ref TEXT,
      sent_at TIMESTAMPTZ,
      delivered_at TIMESTAMPTZ,
      seen_at TIMESTAMPTZ,
      error_detail TEXT,
      UNIQUE(alert_id, device_id, channel),
      CONSTRAINT chk_drill_never_external CHECK (
        NOT (is_drill = TRUE AND channel IN ('push','sms','cbc'))
      )
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id UUID REFERENCES users(id),
      actor_role TEXT NOT NULL,
      workstation_id TEXT,
      ip_address INET,
      request_id TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      from_state TEXT,
      to_state TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_log(created_at DESC);

    CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
    RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'audit_log is append-only; UPDATE and DELETE are forbidden';
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_audit_log_immutable ON audit_log;
    CREATE TRIGGER trg_audit_log_immutable
      BEFORE UPDATE OR DELETE ON audit_log
      FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_audit_log_immutable ON audit_log;
    DROP FUNCTION IF EXISTS prevent_audit_log_mutation();
    DROP TABLE IF EXISTS audit_log CASCADE;
    DROP TABLE IF EXISTS delivery_receipts CASCADE;
    DROP TABLE IF EXISTS volunteer_participation_requests CASCADE;
    DROP TABLE IF EXISTS volunteers CASCADE;
    DROP TABLE IF EXISTS tracks CASCADE;
    DROP TABLE IF EXISTS sightings CASCADE;
    DROP TABLE IF EXISTS road_networks CASCADE;
    DROP TABLE IF EXISTS exits CASCADE;
    DROP TABLE IF EXISTS sectors CASCADE;
    DROP TABLE IF EXISTS alert_versions CASCADE;
    DROP TABLE IF EXISTS alerts CASCADE;
    DROP TABLE IF EXISTS devices CASCADE;
    DROP TABLE IF EXISTS refresh_tokens CASCADE;
    DROP TABLE IF EXISTS users CASCADE;
    DROP TABLE IF EXISTS workstations CASCADE;
    DROP TABLE IF EXISTS roles CASCADE;
  `);
};
