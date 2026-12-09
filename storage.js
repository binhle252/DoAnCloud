/*
 * FILE NÀY LÀM GÌ?
 *   Cung cấp lớp lưu trữ dữ liệu dùng chung cho cả 4 microservice.
 *   Tùy vào biến môi trường `DATABASE_URL`, file sẽ tự động chọn 1 trong 2 chế độ:
 *
 *     - Có DATABASE_URL      --> PostgreSQLStore : Lưu vào bảng `cloudride_<tên>` (dùng trên Neon / Heroku)
 *     - Không có DATABASE_URL -> JsonStore       : Lưu vào file `data/<tên>.json` (dùng cục bộ / Docker / K8s PVC)
 *
 *   Cả hai chế độ đều có cùng bộ hàm: init, list, findById, findByField, filterByField, insert, update, ping, close.
 *   Nhờ vậy code nghiệp vụ trong service.js không cần quan tâm bên dưới đang lưu bằng JSON hay PostgreSQL.
 */

const fs = require('node:fs');
const path = require('node:path');

// Chỉ cho phép tạo kho dữ liệu cho 4 dịch vụ hợp lệ
const ALLOWED_SERVICES = new Set(['user', 'driver', 'payment', 'ride']);

// Danh sách trắng các tên trường được phép tìm kiếm (giúp chống SQL Injection ở truy vấn PostgreSQL JSONB)
const ALLOWED_FIELDS = new Set(['rideId', 'userId', 'driverId', 'phone', 'username']);

function assertValidField(field) {
  if (!ALLOWED_FIELDS.has(field)) {
    throw Error(`Unsupported query field: ${field}`);
  }
}

// ==================== 1. CHẾ ĐỘ LƯU FILE JSON (CỤC BỘ / DOCKER / K8S) ====================

function createJsonStore(serviceName, defaultRecords) {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const file = path.join(dir, `${serviceName}.json`);
  let records = [];

  /**
   * Ghi dữ liệu xuống đĩa theo kiểu an toàn (atomic write):
   * Ghi ra file tạm `.tmp` trong cùng thư mục DATA_DIR trước, rồi mới đổi tên đè lên file chính.
   * Cách này tránh hỏng hoặc mất trắng file JSON nếu container bị tắt đột ngột giữa lúc đang ghi.
   */
  const save = () => {
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Bỏ qua nếu không dọn được file tạm
      }
      throw err;
    }
  };

  return {
    mode: 'json',

    // Khởi tạo thư mục, đọc file JSON sẵn có và nạp bổ sung các bản ghi mẫu còn thiếu
    async init() {
      fs.mkdirSync(dir, { recursive: true });
      records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      let added = false;
      for (const rec of defaultRecords) {
        if (!records.some(x => x.id === rec.id)) {
          records.push({ ...rec });
          added = true;
        }
      }
      if (added) save();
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

    // Thêm bản ghi mới (bỏ qua nếu trùng id) và lưu ngay xuống file
    async insert(record) {
      if (!records.some(x => x.id === record.id)) {
        records.push(record);
        save();
      }
      return record;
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

  // Mỗi microservice có 1 bảng riêng: cloudride_user, cloudride_driver, cloudride_payment, cloudride_ride
  const table = `cloudride_${serviceName}`;

  return {
    mode: 'postgres',

    // Tạo bảng nếu chưa có, tạo chỉ mục duy nhất (UNIQUE INDEX) và chèn dữ liệu mẫu
    async init() {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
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
      if (defaultRecords.length > 0) {
        for (const rec of defaultRecords) {
          await pool.query(
            `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
            [rec.id, JSON.stringify(rec)]
          );
        }
      }
    },

    // Lấy toàn bộ bản ghi theo thứ tự tạo cũ -> mới
    async list() {
      const res = await pool.query(`SELECT data FROM ${table} ORDER BY created_at ASC`);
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
        `SELECT data FROM ${table} WHERE data->>'${field}' = $1 ORDER BY created_at ASC`,
        [value]
      );
      return res.rows.map(r => r.data);
    },

    // Thêm bản ghi mới vào bảng PostgreSQL
    async insert(record) {
      await pool.query(
        `INSERT INTO ${table} (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
        [record.id, JSON.stringify(record)]
      );
      return record;
    },

    // Đọc bản ghi hiện tại, áp dụng thay đổi rồi lưu lại vào cột JSONB `data`
    async update(id, updater) {
      const current = await this.findById(id);
      if (!current) return null;
      const next = typeof updater === 'function' ? updater({ ...current }) : { ...current, ...updater };
      const finalRecord = { ...next, id };
      await pool.query(`UPDATE ${table} SET data = $2::jsonb WHERE id = $1`, [
        id,
        JSON.stringify(finalRecord)
      ]);
      return finalRecord;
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
  if (!ALLOWED_SERVICES.has(serviceName)) {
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

module.exports = { createStore };
