const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_SERVICES = new Set(['user', 'driver', 'payment', 'ride']);
const ALLOWED_FIELDS = new Set(['rideId', 'userId']);

function assertValidField(field) {
  if (!ALLOWED_FIELDS.has(field)) {
    throw Error(`Unsupported query field: ${field}`);
  }
}

function createJsonStore(serviceName, defaultRecords) {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const file = path.join(dir, `${serviceName}.json`);
  let records = [];

  const save = () => fs.writeFileSync(file, JSON.stringify(records, null, 2));

  return {
    mode: 'json',
    async init() {
      fs.mkdirSync(dir, { recursive: true });
      records = fs.existsSync(file)
        ? JSON.parse(fs.readFileSync(file, 'utf8'))
        : defaultRecords.map(r => ({ ...r }));
    },
    async list() {
      return [...records];
    },
    async findById(id) {
      return records.find(x => x.id === id) || null;
    },
    async findByField(field, value) {
      assertValidField(field);
      return records.find(x => x[field] === value) || null;
    },
    async filterByField(field, value) {
      assertValidField(field);
      return records.filter(x => x[field] === value);
    },
    async insert(record) {
      if (!records.some(x => x.id === record.id)) {
        records.push(record);
        save();
      }
      return record;
    },
    async ping() {},
    async close() {}
  };
}

function createPostgresStore(serviceName, defaultRecords) {
  const { Pool } = require('pg');
  const connectionString = process.env.DATABASE_URL;
  const needsSsl =
    !/localhost|127\.0\.0\.1/.test(connectionString) && process.env.PGSSLMODE !== 'disable';
  const rejectUnauthorized = process.env.PGSSLREJECT_UNAUTHORIZED !== 'false';

  const pool = new Pool({
    connectionString,
    ssl: needsSsl ? { rejectUnauthorized } : false
  });

  const table = `cloudride_${serviceName}`;

  return {
    mode: 'postgres',
    async init() {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
      );
      if (defaultRecords.length > 0) {
        const res = await pool.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
        if (res.rows[0].count === 0) {
          for (const rec of defaultRecords) {
            await pool.query(
              `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
              [rec.id, JSON.stringify(rec)]
            );
          }
        }
      }
    },
    async list() {
      const res = await pool.query(`SELECT data FROM ${table} ORDER BY created_at ASC`);
      return res.rows.map(r => r.data);
    },
    async findById(id) {
      const res = await pool.query(`SELECT data FROM ${table} WHERE id = $1 LIMIT 1`, [id]);
      return res.rows[0]?.data || null;
    },
    async findByField(field, value) {
      assertValidField(field);
      const res = await pool.query(`SELECT data FROM ${table} WHERE data->>'${field}' = $1 LIMIT 1`, [
        value
      ]);
      return res.rows[0]?.data || null;
    },
    async filterByField(field, value) {
      assertValidField(field);
      const res = await pool.query(
        `SELECT data FROM ${table} WHERE data->>'${field}' = $1 ORDER BY created_at ASC`,
        [value]
      );
      return res.rows.map(r => r.data);
    },
    async insert(record) {
      await pool.query(
        `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
        [record.id, JSON.stringify(record)]
      );
      return record;
    },
    async ping() {
      await pool.query('SELECT 1');
    },
    async close() {
      await pool.end();
    }
  };
}

function createStore(serviceName, defaultRecords = []) {
  if (!ALLOWED_SERVICES.has(serviceName)) {
    throw Error(`Unknown service: ${serviceName}`);
  }
  return process.env.DATABASE_URL
    ? createPostgresStore(serviceName, defaultRecords)
    : createJsonStore(serviceName, defaultRecords);
}

module.exports = { createStore };
