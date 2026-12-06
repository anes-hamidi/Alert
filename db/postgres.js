/**
 * PostgreSQL + PostGIS connection pool and transaction helper.
 */

const { Pool } = require('pg');

let pool = null;

function createPool(databaseUrl, max = 20) {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required when STORAGE_DRIVER=postgres');
  }
  pool = new Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
  return pool;
}

function getPool() {
  if (!pool) {
    throw new Error('PostgreSQL pool has not been initialized');
  }
  return pool;
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  } finally {
    client.release();
  }
}

async function checkPostgresHealth() {
  if (!pool) return { ok: false, driver: 'none' };
  const res = await pool.query('SELECT PostGIS_Version() AS postgis_version');
  return { ok: true, postgis: res.rows[0]?.postgis_version || 'unknown' };
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  createPool,
  getPool,
  withTransaction,
  checkPostgresHealth,
  closePool
};
