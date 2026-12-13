/*
 * FILE NÀY LÀM GÌ?
 *   Cung cấp lớp lưu trữ dữ liệu dùng chung cho cả 4 microservice.
 *   Tùy vào biến môi trường `DATABASE_URL`, file sẽ tự động chọn 1 trong 2 chế độ:
 *
 *     - Có DATABASE_URL      --> PostgreSQLStore : Lưu vào bảng `cloudride_<tên>` (dùng trên Neon / Heroku)
 *     - Không có DATABASE_URL -> JsonStore       : Lưu vào file `data/<tên>.json` (dùng cục bộ / Docker volume)
 *
 *   Cả hai chế độ đều có cùng bộ hàm: init, list, findById, findByField, filterByField, nextId, insert, update, ping, close.
 *   Nhờ vậy code nghiệp vụ trong service.js không cần quan tâm bên dưới đang lưu bằng JSON hay PostgreSQL.
 */

const fs = require('node:fs');
const path = require('node:path');

// Mỗi dịch vụ có bộ đếm riêng. Không dùng số dòng làm mã mới.
const ID_PREFIX = { user: 'user', driver: 'd', payment: 'payment', ride: 'ride' };

// Danh sách trắng các tên trường được phép tìm kiếm (giúp chống SQL Injection ở truy vấn PostgreSQL JSONB)
const ALLOWED_FIELDS = new Set(['rideId', 'userId', 'driverId', 'phone', 'username']);

function assertValidField(field) {
  if (!ALLOWED_FIELDS.has(field)) {
    throw Error(`Unsupported query field: ${field}`);
  }
}

// Tài khoản demo có khác so với bản ghi đang lưu không (SĐT, username, mật khẩu, vai trò, tên)
function isSeedUserOutdated(existing, rec) {
  return ['phone', 'username', 'passwordHash', 'role', 'driverId', 'name'].some(
    key => (existing?.[key] ?? null) !== (rec[key] ?? null)
  );
}

// ==================== 1. CHẾ ĐỘ LƯU FILE JSON (CỤC BỘ / DOCKER) ====================

function createJsonStore(serviceName, defaultRecords) {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const file = path.join(dir, `${serviceName}.json`);
  const prefix = ID_PREFIX[serviceName];
  const counterFile = path.join(dir, serviceName + '.seq');
  let records = [];
  let lastNumber = 0;

  /**
   * Ghi dữ liệu xuống đĩa theo kiểu an toàn (atomic write):
   * Ghi ra file tạm `.tmp` trong cùng thư mục DATA_DIR trước, rồi mới đổi tên đè lên file chính.
   * Cách này tránh hỏng hoặc mất trắng file JSON nếu container bị tắt đột ngột giữa lúc đang ghi.
   */
  const writeAtomic = (target, content) => {
    const tmp = target + '.tmp';
    try {
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, target);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Bỏ qua nếu không dọn được file tạm
      }
      throw err;
    }
  };

  const save = () => writeAtomic(file, JSON.stringify(records, null, 2));

  // JSON chạy một tiến trình cho mỗi dịch vụ. Lưu số trước khi gọi Payment
  // để không dùng lại mã chuyến khi dịch vụ khởi động lại giữa chừng.
  function nextId() {
    if (!Number.isSafeInteger(lastNumber + 1)) throw Error('Bộ đếm ID không hợp lệ');
    writeAtomic(counterFile, String(++lastNumber));
    return prefix + lastNumber;
  }

  return {
    mode: 'json',
    nextId,

    // Khởi tạo thư mục, đọc file JSON sẵn có và nạp bổ sung các bản ghi mẫu còn thiếu
    async init() {
      fs.mkdirSync(dir, { recursive: true });
      records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      let changed = false;
      for (const rec of defaultRecords) {
        const idx = records.findIndex(x => x.id === rec.id);
        if (serviceName !== 'user') {
          // Driver / Ride / Payment: chỉ thêm bản ghi mẫu còn thiếu, không ghi đè dữ liệu đang chạy
          if (idx === -1) {
            records.push({ ...rec });
            changed = true;
          }
          continue;
        }
        // User: đồng bộ tài khoản demo (SĐT, mật khẩu) nhưng không giành SĐT/username của người khác
        const conflict = records.some(
          x =>
            x.id !== rec.id &&
            ((rec.phone && x.phone === rec.phone) || (rec.username && x.username === rec.username))
        );
        if (conflict) continue;
        if (idx === -1) {
          records.push({ ...rec });
          changed = true;
        } else if (isSeedUserOutdated(records[idx], rec)) {
          records[idx] = { ...records[idx], ...rec };
          changed = true;
        }
      }
      if (changed) save();
      const saved = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;
      if (!Number.isSafeInteger(saved) || saved < 0) throw Error('Bộ đếm ID không hợp lệ');
      const pattern = new RegExp('^' + prefix + '([1-9][0-9]*)$');
      lastNumber = records.reduce((max, row) => Math.max(max, Number(pattern.exec(row.id)?.[1] || 0)), saved);
    },

    // Lấy toàn bộ danh sách bản ghi
    async list() {
      return [...records];
    },

    // Tìm 1 bản ghi theo id
    async findById(id) {
      return records.find(x => x.id === id) || null;
    },

    // Tìm 1 bản ghi đầu tiên khớp `record[field] === value`
    async findByField(field, value) {
      assertValidField(field);
      return records.find(x => x[field] === value) || null;
    },

    // Lọc tất cả bản ghi có `record[field] === value`
    async filterByField(field, value) {
      assertValidField(field);
      return records.filter(x => x[field] === value);
    },

    // Không tạo thêm thanh toán khi nhận lại yêu cầu của cùng chuyến.
    async insert(record) {
      if (serviceName === 'payment' && record.rideId) {
        const existing = records.find(x => x.rideId === record.rideId);
        if (existing) return existing;
      }
      const row = { ...record, id: record.id ?? nextId() };
      if (records.some(x => x.id === row.id)) throw Error('Trùng ID ' + row.id);
      records.push(row);
      try {
        save();
      } catch (err) {
        records.pop();
        throw err;
      }
      return row;
    },

    // Cập nhật 1 bản ghi theo id (nhận object cần gộp hoặc hàm chuyển đổi `current => next`)
    async update(id, updater) {
      const idx = records.findIndex(x => x.id === id);
      if (idx === -1) return null;
      const current = records[idx];
      const next = typeof updater === 'function' ? updater({ ...current }) : { ...current, ...updater };
      records[idx] = { ...next, id };
      save();
      return records[idx];
    },

    // Kiểm tra kết nối khi gọi /health (với file JSON luôn sẵn sàng)
    async ping() {},

    // Đóng kết nối khi tắt tiến trình
    async close() {}
  };
}

// ==================== 2. CHẾ ĐỘ LƯU POSTGRESQL (CLOUD NEON / HEROKU) ====================

function createPostgresStore(serviceName, defaultRecords) {
  const { Pool } = require('pg');
  const connectionString = process.env.DATABASE_URL;

  // Bật SSL tự động khi kết nối Database Cloud (tắt SSL nếu chạy Postgres tại localhost)
  const needsSsl =
    !/localhost|127\.0\.0\.1/.test(connectionString) && process.env.PGSSLMODE !== 'disable';
  const rejectUnauthorized = process.env.PGSSLREJECT_UNAUTHORIZED !== 'false';

  const pool = new Pool({
    connectionString,
    ssl: needsSsl ? { rejectUnauthorized } : false
  });
  // pg tự loại kết nối rỗi đã bị đóng. Chỉ ghi mã lỗi, không in chuỗi kết nối.
  pool.on('error', err => {
    console.warn(`[${serviceName}] Mất kết nối PostgreSQL đang rỗi (${err.code || 'UNKNOWN'})`);
  });

  // Mỗi microservice có 1 bảng riêng: cloudride_user, cloudride_driver, cloudride_payment, cloudride_ride
  const table = `cloudride_${serviceName}`;

  const prefix = ID_PREFIX[serviceName];
  const sequence = table + '_id_seq';

  async function nextId() {
    const result = await pool.query(`SELECT nextval('${sequence}') AS n`);
    return prefix + result.rows[0].n;
  }

  return {
    mode: 'postgres',
    nextId,

    // Tạo bảng nếu chưa có, tạo chỉ mục duy nhất (UNIQUE INDEX) và chèn dữ liệu mẫu
    async init() {
      // ICU sắp xếp theo phần số khi ORDER BY id trên Neon (d2 đứng trước d10).
      const icu = await pool.query("SELECT 1 FROM pg_collation WHERE collprovider = 'i' LIMIT 1");
      if (icu.rowCount) {
        await pool.query("CREATE COLLATION IF NOT EXISTS cloudride_numeric (provider = icu, locale = 'und-u-kn-true')");
      }
      const order = icu.rowCount ? 'COLLATE cloudride_numeric' : '';
      await pool.query(
        `CREATE TABLE IF NOT EXISTS ${table} (id TEXT ${order} PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
      );
      if (serviceName === 'user') {
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_cloudride_user_phone ON ${table} ((data->>'phone')) WHERE data->>'phone' IS NOT NULL AND data->>'phone' <> ''`
        );
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_cloudride_user_username ON ${table} ((data->>'username')) WHERE data->>'username' IS NOT NULL AND data->>'username' <> ''`
        );
      } else if (serviceName === 'driver') {
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_cloudride_driver_plate ON ${table} ((UPPER(TRIM(data->>'plate')))) WHERE data->>'plate' IS NOT NULL AND data->>'plate' <> ''`
        );
      } else if (serviceName === 'payment') {
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_cloudride_payment_ride ON ${table} ((data->>'rideId')) WHERE data->>'rideId' IS NOT NULL AND data->>'rideId' <> ''`
        );
      }
      for (const rec of defaultRecords) {
        if (serviceName !== 'user') {
          await pool.query(
            `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
            [rec.id, JSON.stringify(rec)]
          );
          continue;
        }
        // User: đồng bộ tài khoản demo khi deploy lên Heroku/Neon (DB cũ có thể còn SĐT demo cũ)
        const conflict = await pool.query(
          `SELECT 1 FROM ${table} WHERE id <> $1 AND ((data->>'phone' IS NOT NULL AND data->>'phone' = $2) OR (data->>'username' IS NOT NULL AND data->>'username' = $3)) LIMIT 1`,
          [rec.id, rec.phone || null, rec.username || null]
        );
        if (conflict.rows.length) continue;
        const existing = await pool.query(`SELECT data FROM ${table} WHERE id = $1 LIMIT 1`, [rec.id]);
        if (!existing.rows.length) {
          await pool.query(
            `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
            [rec.id, JSON.stringify(rec)]
          );
        } else if (isSeedUserOutdated(existing.rows[0].data, rec)) {
          await pool.query(`UPDATE ${table} SET data = $2::jsonb WHERE id = $1`, [
            rec.id,
            JSON.stringify({ ...existing.rows[0].data, ...rec })
          ]);
        }
      }
      // Khởi tạo sau dữ liệu mẫu. Không đặt lại số đã cấp khi khởi động lại.
      const result = await pool.query(
        `SELECT COALESCE(MAX(substring(id FROM '^${prefix}([1-9][0-9]*)$')::bigint), 0) + 1 AS start_at FROM ${table}`
      );
      await pool.query(`CREATE SEQUENCE IF NOT EXISTS ${sequence} START WITH ${result.rows[0].start_at}`);
    },

    // Lấy toàn bộ bản ghi theo thứ tự tạo cũ -> mới
    async list() {
      const res = await pool.query(`SELECT data FROM ${table} ORDER BY created_at, id`);
      return res.rows.map(r => r.data);
    },

    // Tìm 1 bản ghi theo khóa chính id
    async findById(id) {
      const res = await pool.query(`SELECT data FROM ${table} WHERE id = $1 LIMIT 1`, [id]);
      return res.rows[0]?.data || null;
    },

    // Tìm 1 bản ghi theo một trường bên trong cột JSONB `data`
    async findByField(field, value) {
      assertValidField(field);
      const res = await pool.query(`SELECT data FROM ${table} WHERE data->>'${field}' = $1 LIMIT 1`, [
        value
      ]);
      return res.rows[0]?.data || null;
    },

    // Lọc tất cả bản ghi có `data->>field = value`
    async filterByField(field, value) {
      assertValidField(field);
      const res = await pool.query(
        `SELECT data FROM ${table} WHERE data->>'${field}' = $1 ORDER BY created_at, id`,
        [value]
      );
      return res.rows.map(r => r.data);
    },

    // Từ chối trùng khóa để không trả về bản ghi chưa từng được lưu.
    async insert(record) {
      const row = { ...record, id: record.id ?? await nextId() };
      await pool.query(
        `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb)`,
        [row.id, JSON.stringify(row)]
      );
      return row;
    },

    // Đọc bản ghi hiện tại với khóa hàng (SELECT ... FOR UPDATE) rồi mới áp dụng thay đổi:
    // 2 request cập nhật cùng bản ghi đồng thời được tuần tự hóa, không còn "ghi sau đè ghi trước".
    async update(id, updater) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const locked = await client.query(`SELECT data FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        if (!locked.rows.length) {
          await client.query('COMMIT');
          return null;
        }
        const current = locked.rows[0].data;
        const next = typeof updater === 'function' ? updater({ ...current }) : { ...current, ...updater };
        const finalRecord = { ...next, id };
        await client.query(`UPDATE ${table} SET data = $2::jsonb WHERE id = $1`, [
          id,
          JSON.stringify(finalRecord)
        ]);
        await client.query('COMMIT');
        return finalRecord;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // kết nối có thể đã đứt — không cần rollback nữa
        }
        throw err;
      } finally {
        client.release();
      }
    },

    // Kiểm tra kết nối tới PostgreSQL có còn sống không
    async ping() {
      await pool.query('SELECT 1');
    },

    // Đóng pool kết nối khi tắt server
    async close() {
      await pool.end();
    }
  };
}

// ==================== 3. HÀM KHỞI TẠO KHO DỮ LIỆU CHUNG ====================

function createStore(serviceName, defaultRecords = []) {
  if (!Object.hasOwn(ID_PREFIX, serviceName)) {
    throw Error(`Unknown service: ${serviceName}`);
  }
  const requirePostgres = process.env.REQUIRE_POSTGRES === '1' || Boolean(process.env.DYNO);
  if (!process.env.DATABASE_URL && requirePostgres) {
    throw Error(
      'Thiếu biến môi trường DATABASE_URL trên môi trường Cloud (không cho phép rơi về JSON cục bộ)'
    );
  }
  return process.env.DATABASE_URL
    ? createPostgresStore(serviceName, defaultRecords)
    : createJsonStore(serviceName, defaultRecords);
}

module.exports = { createStore, ID_PREFIX };
