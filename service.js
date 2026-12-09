/*
 * FILE NÀY LÀM GÌ?
 *   Cả 4 Microservice (user, driver, payment, ride) đều chạy chung từ 1 file này.
 *   Khi khởi động bằng `node service.js <tên_service>` (hoặc qua boot.js):
 *     - Biến `serviceName` sẽ nhận giá trị 'user' | 'driver' | 'payment' | 'ride'.
 *     - Mỗi tiến trình chỉ mở kho dữ liệu (`store`) và các API thuộc đúng service đó.
 *
 * BỐ CỤC FILE:
 *   1. Cấu hình & dữ liệu mẫu (tài khoản demo + tài xế mẫu)
 *   2. Các hàm hỗ trợ dùng chung (gọi nội bộ `callInternalService`, tính khoảng cách, tính giá cước, kiểm tra quyền)
 *   3. 4 hàm xử lý route tương ứng 4 Microservice:
 *        - handleUserRoutes
 *        - handleDriverRoutes
 *        - handlePaymentRoutes
 *        - handleRideRoutes
 *   4. HTTP Server chính (chỉ ~40 dòng: /health -> x-internal-token -> rẽ nhánh sang 4 hàm trên)
 *   5. Khởi động & tắt an toàn
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { createStore } = require('./storage.js');
const { hashPassword, verifyPassword, signToken, verifyToken, publicUser } = require('./auth.js');

// ==================== 1. CẤU HÌNH & DỮ LIỆU MẪU ====================

const MAX_BODY_BYTES = 10000;
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 12000);
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN || '').trim();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const serviceName = process.argv[2];

const normalizeBaseUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

// Dữ liệu mẫu tự động nạp lần đầu nếu database/file JSON chưa có
// (4 tài khoản mẫu để demo nhanh 3 vai trò + 3 tài xế mẫu d1, d2 đã duyệt, d3 chờ duyệt)
const defaults = {
  user: [
    {
      id: 'demo-customer',
      name: 'Nguyễn Văn Khách',
      phone: '0901000001',
      role: 'customer',
      passwordHash: hashPassword('123456', 'cloudride-salt-customer')
    },
    {
      id: 'demo-driver-d1',
      name: 'Nguyễn Minh',
      phone: '0902000001',
      role: 'driver',
      driverId: 'd1',
      passwordHash: hashPassword('123456', 'cloudride-salt-driver-d1')
    },
    {
      id: 'demo-driver-d2',
      name: 'Trần An',
      phone: '0902000002',
      role: 'driver',
      driverId: 'd2',
      passwordHash: hashPassword('123456', 'cloudride-salt-driver-d2')
    },
    {
      id: 'demo-admin',
      name: 'Quản trị CloudRide',
      phone: '0909000000',
      role: 'admin',
      passwordHash: hashPassword('admin123', 'cloudride-salt-admin')
    },
    {
      id: 'default-admin',
      name: 'Quản trị viên',
      username: ADMIN_USERNAME,
      role: 'admin',
      passwordHash: hashPassword(ADMIN_PASSWORD, 'cloudride-salt-admin-default')
    }
  ],
  ride: [],
  payment: [],
  driver: [
    {
      id: 'd1',
      name: 'Nguyễn Minh',
      vehicle: 'Honda Vision',
      plate: '59-A1 234.56',
      lat: 10.7805,
      lng: 106.6951,
      approvalStatus: 'approved'
    },
    {
      id: 'd2',
      name: 'Trần An',
      vehicle: 'Yamaha Grande',
      plate: '59-B2 456.78',
      lat: 10.768,
      lng: 106.688,
      approvalStatus: 'approved'
    },
    {
      id: 'd3',
      name: 'Lê Quốc Bảo',
      vehicle: 'Honda Air Blade',
      plate: '59-C3 789.01',
      lat: 10.732,
      lng: 106.721,
      approvalStatus: 'pending'
    }
  ]
};

if (!defaults[serviceName]) throw Error('Unknown service');

// Mỗi service kết nối với bảng PostgreSQL hoặc file JSON riêng của mình
const store = createStore(serviceName, defaults[serviceName]);

// Địa chỉ liên lạc giữa các microservice trong mạng nội bộ
const urls = {
  user: normalizeBaseUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: normalizeBaseUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: normalizeBaseUrl(process.env.PAYMENT_URL, 'http://localhost:3003'),
  ride: normalizeBaseUrl(process.env.RIDE_URL, 'http://localhost:3004')
};

// Khóa theo mã chuyến giúp chống xử lý trùng nếu người dùng bấm chuyển trạng thái 2 lần sát nhau
const inFlightRideUpdates = new Set();

// ==================== 2. HÀM HỖ TRỢ DÙNG CHUNG ====================

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const hasControlChars = text => /[\x00-\x1F\x7F]/.test(text);
const normalizePlate = plate => String(plate || '').trim().replace(/\s+/g, ' ').toUpperCase();

// Chỉ trả về thông tin tối thiểu không nhạy cảm khi tra cứu người dùng không kèm Token
function sanitizePublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    role: user.role || 'customer'
  };
}

// Loại bỏ ghi chú nội bộ của tài xế khi nhúng vào danh sách chuyến công khai
function sanitizeDriverForRide(driver) {
  if (!driver) return null;
  const normalized = normalizeDriver(driver);
  const { note: _ignored, ...safe } = normalized;
  return safe;
}

/**
 * Gọi HTTP từ service này sang service khác (ví dụ Ride Service gọi User, Driver, Payment).
 * Tự động gắn `x-internal-token` để service nhận biết đây là cuộc gọi nội bộ hợp lệ.
 */
async function callInternalService(targetService, pathname, method = 'GET', body, authHeader) {
  const headers = { 'content-type': 'application/json' };
  if (INTERNAL_TOKEN) {
    headers['x-internal-token'] = INTERNAL_TOKEN;
  }
  if (authHeader) {
    headers.authorization = authHeader;
  }

  let response;
  try {
    response = await fetch(urls[targetService] + pathname, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    });
  } catch {
    throw new HttpError(503, `Không kết nối được ${targetService} service`);
  }

  let data = {};
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(502, `Phản hồi từ ${targetService} service không hợp lệ`);
  }

  if (!response.ok) {
    throw new HttpError(response.status, data.error || `Lỗi từ ${targetService} service`);
  }
  return data;
}

/**
 * Công thức Haversine: tính khoảng cách đường chim bay (đơn vị: km) giữa 2 tọa độ GPS.
 * Bán kính Trái Đất = 6371 km.
 */
function calculateDistanceKm(pointA, pointB) {
  const toRadian = deg => (deg * Math.PI) / 180;
  const dLat = toRadian(pointB.lat - pointA.lat);
  const dLng = toRadian(pointB.lng - pointA.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadian(pointA.lat)) * Math.cos(toRadian(pointB.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function isValidPoint(point) {
  return (
    point &&
    typeof point.lat === 'number' &&
    typeof point.lng === 'number' &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    Math.abs(point.lat) <= 90 &&
    Math.abs(point.lng) <= 180
  );
}

function isSamePoint(pointA, pointB) {
  return pointA.lat === pointB.lat && pointA.lng === pointB.lng;
}

/**
 * Tính báo giá dự kiến:
 *   - Quãng đường thực tế ước tính = đường chim bay * 1.25 (tối thiểu 0.5 km).
 *   - Giá cước = 12.000đ mở cửa + 7.000đ/km, làm tròn lên bội số 1.000đ.
 */
function calculateQuote(pickup, destination) {
  const km = Math.max(0.5, calculateDistanceKm(pickup, destination) * 1.25);
  return {
    distanceKm: Number(km.toFixed(2)),
    fare: Math.ceil((12000 + km * 7000) / 1000) * 1000
  };
}

function parseJsonBody(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'Dữ liệu JSON không hợp lệ');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Dữ liệu JSON không hợp lệ');
  }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Dữ liệu quá lớn');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/**
 * Kiểm tra người dùng đã đăng nhập chưa (401) và có đúng vai trò cho phép không (403).
 */
function requireAuth(req, allowedRoles) {
  const claims = verifyToken(req.headers.authorization);
  if (!claims) {
    throw new HttpError(401, 'Vui lòng đăng nhập để thực hiện thao tác này');
  }
  if (allowedRoles && !allowedRoles.includes(claims.role)) {
    throw new HttpError(403, 'Bạn không có quyền thực hiện thao tác này');
  }
  return claims;
}

// Đảm bảo dữ liệu tài xế cũ (chưa có trường approvalStatus) mặc định coi như đã duyệt
const normalizeDriver = driver =>
  driver ? { ...driver, approvalStatus: driver.approvalStatus || 'approved' } : null;

function createUserAuthToken(user) {
  const safeUser = publicUser(user);
  return signToken({
    id: safeUser.id,
    name: safeUser.name,
    phone: safeUser.phone || '',
    role: safeUser.role || 'customer',
    driverId: safeUser.driverId || null
  });
}

// Tìm thông tin hồ sơ tài xế cho danh sách các chuyến đi (dùng trong GET /rides)
async function resolveDriversMap(rides) {
  const approvedDrivers = await callInternalService('driver', '/drivers');
  const map = new Map(approvedDrivers.map(driver => [driver.id, driver]));

  // Nếu có chuyến gắn với tài xế đã bị khóa/từ chối thì hỏi bổ sung theo từng id
  const missingIds = [...new Set(rides.map(ride => ride.driverId).filter(id => id && !map.has(id)))];
  await Promise.all(
    missingIds.map(async id => {
      try {
        const driver = await callInternalService('driver', '/drivers/' + encodeURIComponent(id));
        if (driver) map.set(id, driver);
      } catch {
        // Nếu tài xế không còn tồn tại thì để driver là null
      }
    })
  );
  return map;
}

// ==================== 3. ROUTE CỦA 4 MICROSERVICE ====================

/**
 * SERVICE 1: USER & AUTH SERVICE (cổng 3001)
 * Quản lý hồ sơ người dùng, đăng ký, đăng nhập và xác thực Bearer Token.
 */
async function handleUserRoutes(req, res, requestUrl, parts, body) {
  const viaGateway = req.headers['x-via-gateway'] === '1';

  // 1. Tạo nhanh người dùng khách vãng lai khi đặt xe chưa đăng nhập
  if (req.method === 'POST' && requestUrl.pathname === '/users') {
    if (
      typeof body.name !== 'string' ||
      !body.name.trim() ||
      body.name.trim().length > 80 ||
      hasControlChars(body.name)
    ) {
      throw new HttpError(400, 'Vui lòng nhập tên hợp lệ');
    }
    const user = await store.insert({ id: crypto.randomUUID(), name: body.name.trim(), role: 'customer' });
    sendJson(res, 200, publicUser(user));
    return true;
  }

  // 2. Lấy thông tin 1 người dùng theo id:
  //    - Có Token qua Gateway: kiểm tra chính chủ hoặc Admin (chống IDOR -> 403)
  //    - Không Token qua Gateway: chỉ trả `{ id, name, role }`, ẩn SĐT và thông tin nhạy cảm
  //    - Gọi nội bộ (không có x-via-gateway): trả `publicUser(user)` để Ride Service kiểm tra `driverId`
  if (req.method === 'GET' && parts[0] === 'users' && parts[1]) {
    const user = await store.findById(parts[1]);
    if (!user) throw new HttpError(404, 'Không tìm thấy người dùng');

    if (viaGateway) {
      if (req.headers.authorization) {
        const actor = requireAuth(req);
        if (actor.role !== 'admin' && actor.id !== parts[1]) {
          throw new HttpError(403, 'Bạn không có quyền xem thông tin người dùng khác');
        }
        sendJson(res, 200, publicUser(user));
      } else {
        sendJson(res, 200, sanitizePublicUser(user));
      }
      return true;
    }

    sendJson(res, 200, publicUser(user));
    return true;
  }

  // 3. Đăng ký tài khoản mới (Khách hàng hoặc Tài xế)
  if (req.method === 'POST' && requestUrl.pathname === '/auth/register') {
    const role = typeof body.role === 'string' ? body.role.trim() : 'customer';
    if (role === 'admin') {
      throw new HttpError(403, 'Không thể tự đăng ký tài khoản quản trị');
    }
    if (!['customer', 'driver'].includes(role)) {
      throw new HttpError(400, 'Vai trò không hợp lệ');
    }

    const userName = typeof body.name === 'string' ? body.name.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!userName || userName.length > 80 || hasControlChars(userName)) {
      throw new HttpError(400, 'Vui lòng nhập tên từ 1 đến 80 ký tự');
    }
    if (!/^0?\d{9,11}$/.test(phone)) {
      throw new HttpError(400, 'Số điện thoại không hợp lệ (9–11 chữ số)');
    }
    if (password.length < 6 || password.length > 100) {
      throw new HttpError(400, 'Mật khẩu phải từ 6 ký tự trở lên');
    }

    const existing = await store.findByField('phone', phone);
    if (existing) {
      throw new HttpError(409, 'Số điện thoại này đã được đăng ký');
    }

    // Nếu đăng ký làm tài xế thì gọi sang Driver Service để tạo hồ sơ ở trạng thái "pending" (chờ Admin duyệt)
    let driver = null;
    if (role === 'driver') {
      const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
      const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
      if (
        !vehicle ||
        vehicle.length > 60 ||
        hasControlChars(vehicle) ||
        plate.length < 3 ||
        plate.length > 24 ||
        hasControlChars(plate)
      ) {
        throw new HttpError(400, 'Tài xế phải nhập đầy đủ tên xe và biển số hợp lệ');
      }
      driver = await callInternalService('driver', '/drivers', 'POST', {
        name: userName,
        vehicle,
        plate,
        lat: body.lat,
        lng: body.lng
      });
    }

    const newUser = {
      id: crypto.randomUUID(),
      name: userName,
      phone,
      role,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString()
    };
    if (driver) newUser.driverId = driver.id;

    const user = await store.insert(newUser);
    const result = { token: createUserAuthToken(user), user: publicUser(user) };
    if (driver) result.driver = driver;
    sendJson(res, 201, result);
    return true;
  }

  // 4. Đăng nhập bằng số điện thoại hoặc tài khoản (username) + mật khẩu
  if (req.method === 'POST' && requestUrl.pathname === '/auth/login') {
    const loginId =
      (typeof body.username === 'string' && body.username.trim()) ||
      (typeof body.phone === 'string' && body.phone.trim()) ||
      '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!loginId || !password) {
      throw new HttpError(400, 'Vui lòng nhập số điện thoại hoặc tài khoản và mật khẩu');
    }

    let user = await store.findByField('phone', loginId);
    if (!user) {
      user = await store.findByField('username', loginId);
    }
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, 'Số điện thoại, tài khoản hoặc mật khẩu chưa đúng');
    }

    // Nếu tài khoản là tài xế thì lấy kèm hồ sơ tài xế từ Driver Service
    let driver = null;
    if (user.driverId) {
      try {
        driver = await callInternalService('driver', '/drivers/' + encodeURIComponent(user.driverId));
      } catch {
        driver = null;
      }
    }

    const result = { token: createUserAuthToken(user), user: publicUser(user) };
    if (driver) result.driver = driver;
    sendJson(res, 200, result);
    return true;
  }

  // 5. Lấy thông tin tài khoản hiện tại dựa trên Token đang giữ
  if (req.method === 'GET' && requestUrl.pathname === '/auth/me') {
    const claims = requireAuth(req);
    const user = await store.findById(claims.id);
    if (!user) throw new HttpError(404, 'Không tìm thấy người dùng');

    let driver = null;
    if (user.driverId) {
      try {
        driver = await callInternalService('driver', '/drivers/' + encodeURIComponent(user.driverId));
      } catch {
        driver = null;
      }
    }
    sendJson(res, 200, { user: publicUser(user), driver });
    return true;
  }

  return false;
}

/**
 * SERVICE 2: DRIVER SERVICE (cổng 3002)
 * Quản lý danh sách tài xế, duyệt/từ chối/khóa tài xế (Admin), nộp lại hồ sơ và cập nhật tọa độ.
 */
async function handleDriverRoutes(req, res, requestUrl, parts, body) {
  const viaGateway = req.headers['x-via-gateway'] === '1';

  // 1. Lấy danh sách tài xế:
  //    - Mặc định chỉ trả tài xế đã được duyệt (`approved`) để khách đặt xe
  //    - Thêm `?includeAll=1` (chỉ Admin) để xem tất cả trạng thái
  if (req.method === 'GET' && requestUrl.pathname === '/drivers') {
    const allDrivers = (await store.list()).map(normalizeDriver);
    if (requestUrl.searchParams.get('includeAll') === '1') {
      requireAuth(req, ['admin']);
      sendJson(res, 200, allDrivers);
      return true;
    }
    sendJson(res, 200, allDrivers.filter(driver => driver.approvalStatus === 'approved'));
    return true;
  }

  // 2. Xem hồ sơ 1 tài xế theo id
  if (req.method === 'GET' && parts[0] === 'drivers' && parts[1] && !parts[2]) {
    const driver = normalizeDriver(await store.findById(parts[1]));
    if (!driver) throw new HttpError(404, 'Không tìm thấy tài xế');
    sendJson(res, 200, driver);
    return true;
  }

  // 3. Tạo hồ sơ tài xế mới (nếu gọi trực tiếp qua Gateway thì bắt buộc quyền Admin;
  //    nếu User Service gọi nội bộ khi đăng ký tài khoản tài xế thì được phép)
  if (req.method === 'POST' && requestUrl.pathname === '/drivers') {
    if (viaGateway) {
      requireAuth(req, ['admin']);
    }

    const driverName = typeof body.name === 'string' ? body.name.trim() : '';
    const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
    const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
    if (
      !driverName ||
      driverName.length > 80 ||
      hasControlChars(driverName) ||
      !vehicle ||
      vehicle.length > 60 ||
      hasControlChars(vehicle) ||
      plate.length < 3 ||
      plate.length > 24 ||
      hasControlChars(plate)
    ) {
      throw new HttpError(400, 'Thông tin tài xế không hợp lệ');
    }

    const existingDrivers = await store.list();
    const normalizedTargetPlate = normalizePlate(plate);
    if (existingDrivers.some(driver => normalizePlate(driver.plate) === normalizedTargetPlate)) {
      throw new HttpError(409, 'Biển số xe này đã được đăng ký');
    }

    const hasCoords = isValidPoint({ lat: body.lat, lng: body.lng });
    const created = await store.insert({
      id: 'd-' + crypto.randomUUID().slice(0, 8),
      name: driverName,
      vehicle,
      plate,
      lat: hasCoords ? body.lat : 10.775,
      lng: hasCoords ? body.lng : 106.7,
      approvalStatus: 'pending',
      createdAt: new Date().toISOString()
    });
    sendJson(res, 201, created);
    return true;
  }

  // 4. Admin duyệt, từ chối, khóa hoặc mở khóa tài xế
  if (req.method === 'PATCH' && parts[0] === 'drivers' && parts[1] && parts[2] === 'status') {
    requireAuth(req, ['admin']);
    const rawStatus = body.approvalStatus || body.status;
    const nextStatus = typeof rawStatus === 'string' ? rawStatus.trim() : '';
    if (!['approved', 'locked', 'pending', 'rejected'].includes(nextStatus)) {
      throw new HttpError(400, 'Trạng thái duyệt tài xế không hợp lệ');
    }

    // Chặn khóa tài xế đang chạy chuyến (`in_progress`) để tránh treo dở chuyến của khách
    if (nextStatus === 'locked') {
      const assignedRides = await callInternalService(
        'ride',
        '/rides?driverId=' + encodeURIComponent(parts[1])
      );
      if (Array.isArray(assignedRides) && assignedRides.some(ride => ride.status === 'in_progress')) {
        throw new HttpError(409, 'Không thể khóa tài xế đang trong chuyến đi');
      }
    }

    const updated = await store.update(parts[1], current => {
      const next = {
        ...current,
        approvalStatus: nextStatus,
        updatedAt: new Date().toISOString()
      };
      if (nextStatus === 'rejected') {
        next.note =
          typeof body.note === 'string' && body.note.trim()
            ? body.note.trim().slice(0, 160)
            : 'Hồ sơ chưa đạt yêu cầu, vui lòng cập nhật và nộp lại';
      } else if (nextStatus === 'approved') {
        delete next.note;
      } else if (typeof body.note === 'string' && body.note.trim()) {
        next.note = body.note.trim().slice(0, 160);
      }
      return next;
    });
    if (!updated) throw new HttpError(404, 'Không tìm thấy tài xế');
    sendJson(res, 200, normalizeDriver(updated));
    return true;
  }

  // 5. Tài xế bị từ chối (`rejected`) cập nhật lại phương tiện/biển số và nộp lại chờ duyệt
  if (req.method === 'POST' && parts[0] === 'drivers' && parts[1] && parts[2] === 'resubmit') {
    const actor = requireAuth(req, ['driver']);
    if (actor.driverId !== parts[1]) {
      throw new HttpError(403, 'Bạn chỉ được nộp lại hồ sơ của chính mình');
    }

    const existing = normalizeDriver(await store.findById(parts[1]));
    if (!existing) throw new HttpError(404, 'Không tìm thấy tài xế');
    if (existing.approvalStatus !== 'rejected') {
      throw new HttpError(400, 'Chỉ hồ sơ bị từ chối mới có thể nộp lại');
    }

    const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
    const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
    if (
      !vehicle ||
      vehicle.length > 60 ||
      hasControlChars(vehicle) ||
      plate.length < 3 ||
      plate.length > 24 ||
      hasControlChars(plate)
    ) {
      throw new HttpError(400, 'Vui lòng nhập tên xe và biển số hợp lệ để nộp lại');
    }

    const existingDrivers = await store.list();
    const normalizedTargetPlate = normalizePlate(plate);
    const duplicate = existingDrivers.some(
      driver => driver.id !== parts[1] && normalizePlate(driver.plate) === normalizedTargetPlate
    );
    if (duplicate) {
      throw new HttpError(409, 'Biển số xe này đã được tài xế khác đăng ký');
    }

    const updated = await store.update(parts[1], current => {
      const next = {
        ...current,
        vehicle,
        plate,
        approvalStatus: 'pending',
        resubmittedAt: new Date().toISOString()
      };
      delete next.note;
      return next;
    });
    sendJson(res, 200, normalizeDriver(updated));
    return true;
  }

  // 6. Cập nhật tọa độ vị trí hiện tại của tài xế (chỉ chính tài xế đã duyệt hoặc Admin)
  if (req.method === 'PATCH' && parts[0] === 'drivers' && parts[1] && parts[2] === 'location') {
    const actor = requireAuth(req, ['driver', 'admin']);
    if (actor.role !== 'admin' && actor.driverId !== parts[1]) {
      throw new HttpError(403, 'Bạn chỉ được cập nhật vị trí của chính mình');
    }

    const existing = normalizeDriver(await store.findById(parts[1]));
    if (!existing) throw new HttpError(404, 'Không tìm thấy tài xế');
    if (actor.role === 'driver' && existing.approvalStatus !== 'approved') {
      throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
    }
    if (!isValidPoint(body)) {
      throw new HttpError(400, 'Tọa độ tài xế không hợp lệ');
    }

    const updated = await store.update(parts[1], current => ({
      ...current,
      lat: body.lat,
      lng: body.lng,
      locationUpdatedAt: new Date().toISOString()
    }));
    sendJson(res, 200, normalizeDriver(updated));
    return true;
  }

  return false;
}

/**
 * SERVICE 3: PAYMENT SERVICE (cổng 3003)
 * Quản lý tạo và cập nhật giao dịch thanh toán cho từng chuyến đi.
 */
async function handlePaymentRoutes(req, res, requestUrl, parts, body) {
  // 1. Tạo giao dịch thanh toán gắn với 1 chuyến đi:
  //    - Tiền mặt (`cash`)              -> trạng thái ban đầu là `pay_on_arrival` (chưa thu)
  //    - Trực tuyến giả lập (`demo`)   -> trạng thái `paid` ngay lập tức
  if (req.method === 'POST' && requestUrl.pathname === '/payments') {
    if (
      typeof body.rideId !== 'string' ||
      !body.rideId.trim() ||
      !Number.isInteger(body.amount) ||
      body.amount < 0 ||
      !['cash', 'demo'].includes(body.method)
    ) {
      throw new HttpError(400, 'Thanh toán không hợp lệ');
    }

    // Tránh tạo trùng 2 hóa đơn cho cùng 1 rideId
    let payment = await store.findByField('rideId', body.rideId);
    if (!payment) {
      payment = await store.insert({
        id: crypto.randomUUID(),
        rideId: body.rideId,
        amount: body.amount,
        method: body.method,
        status: body.method === 'cash' ? 'pay_on_arrival' : 'paid',
        createdAt: new Date().toISOString()
      });
    }
    sendJson(res, 200, payment);
    return true;
  }

  // 2. Chốt thanh toán (`paid`), hủy giao dịch (`cancelled`) hoặc hoàn tiền giả lập (`refunded`)
  //    Có kiểm tra chống ghi đè giao dịch đã hoàn tất / đã chốt
  if (req.method === 'PATCH' && parts[0] === 'payments' && parts[1]) {
    if (!['paid', 'cancelled', 'refunded'].includes(body.status)) {
      throw new HttpError(400, 'Trạng thái thanh toán không hợp lệ');
    }

    const currentPayment = await store.findById(parts[1]);
    if (!currentPayment) throw new HttpError(404, 'Không tìm thấy giao dịch thanh toán');

    if (['cancelled', 'refunded'].includes(currentPayment.status)) {
      throw new HttpError(409, 'Giao dịch thanh toán đã kết thúc');
    }
    if (currentPayment.status === 'paid' && body.status !== 'refunded') {
      throw new HttpError(409, 'Giao dịch đã được thanh toán trước đó');
    }
    if (body.status === 'refunded' && currentPayment.status !== 'paid') {
      throw new HttpError(400, 'Chỉ có thể hoàn tiền giao dịch đã thanh toán');
    }

    const updated = await store.update(parts[1], current => {
      const next = { ...current, status: body.status };
      const now = new Date().toISOString();
      if (body.status === 'paid') next.paidAt = now;
      if (body.status === 'cancelled') next.cancelledAt = now;
      if (body.status === 'refunded') next.refundedAt = now;
      return next;
    });
    sendJson(res, 200, updated);
    return true;
  }

  return false;
}

/**
 * SERVICE 4: RIDE SERVICE (cổng 3004)
 * Báo giá, điều phối chọn tài xế gần nhất, đặt xe, xem lịch sử và cập nhật trạng thái chuyến.
 */
async function handleRideRoutes(req, res, requestUrl, parts, body) {
  const viaGateway = req.headers['x-via-gateway'] === '1';

  // 1. Báo giá nhanh quãng đường & tiền cước giữa điểm đón và điểm đến
  if (req.method === 'POST' && requestUrl.pathname === '/quote') {
    if (!isValidPoint(body.pickup) || !isValidPoint(body.destination)) {
      throw new HttpError(400, 'Tọa độ không hợp lệ');
    }
    if (isSamePoint(body.pickup, body.destination)) {
      throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
    }
    sendJson(res, 200, calculateQuote(body.pickup, body.destination));
    return true;
  }

  // 2. Đặt chuyến xe mới (phối hợp cả 3 service: User -> Driver -> Payment)
  if (req.method === 'POST' && requestUrl.pathname === '/rides') {
    if (
      !isValidPoint(body.pickup) ||
      !isValidPoint(body.destination) ||
      !['cash', 'demo'].includes(body.method) ||
      typeof body.userId !== 'string' ||
      !body.userId.trim()
    ) {
      throw new HttpError(400, 'Thông tin chuyến đi không hợp lệ');
    }
    if (isSamePoint(body.pickup, body.destination)) {
      throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
    }

    const userId = body.userId.trim();
    if (req.headers.authorization) {
      const actor = requireAuth(req);
      if (actor.role !== 'admin' && actor.id !== userId) {
        throw new HttpError(403, 'Bạn không có quyền đặt xe thay tài khoản khác');
      }
    }

    // Bước A: Xác nhận userId có tồn tại bên User Service
    const user = await callInternalService('user', '/users/' + encodeURIComponent(userId));

    // Nếu bật SINGLE_ACTIVE_RIDE=1 thì chặn khách đang có chuyến chưa hoàn thành đặt thêm chuyến mới
    const existingRides = await store.list();
    if (process.env.SINGLE_ACTIVE_RIDE === '1') {
      const hasOpenRide = existingRides.some(
        ride => ride.userId === userId && ['driver_assigned', 'in_progress'].includes(ride.status)
      );
      if (hasOpenRide) {
        throw new HttpError(409, 'Bạn đang có chuyến chưa hoàn thành');
      }
    }

    // Bước B: Lấy danh sách tài xế đang hoạt động (`approved`) và loại bỏ chính mình (chặn tự nhận chuyến)
    const drivers = await callInternalService('driver', '/drivers');
    if (!Array.isArray(drivers) || !drivers.length) {
      throw new HttpError(503, 'Không có tài xế');
    }
    const candidateDrivers = user.driverId
      ? drivers.filter(driver => driver.id !== user.driverId)
      : drivers;
    if (!candidateDrivers.length) {
      throw new HttpError(400, 'Tài xế không thể tự nhận chuyến do chính mình đặt');
    }

    // Ưu tiên chọn tài xế đang rảnh (chưa có chuyến đang gán hoặc đang chạy)
    const busyDriverIds = new Set(
      existingRides
        .filter(ride => ['driver_assigned', 'in_progress'].includes(ride.status))
        .map(ride => ride.driverId)
    );
    const idleDrivers = candidateDrivers.filter(driver => !busyDriverIds.has(driver.id));
    if (process.env.STRICT_DRIVER_BUSY === '1' && !idleDrivers.length) {
      throw new HttpError(503, 'Hiện tất cả tài xế đều đang bận');
    }
    const driverPool = idleDrivers.length ? idleDrivers : candidateDrivers;

    const nearestDriver = [...driverPool].sort(
      (driverA, driverB) =>
        calculateDistanceKm(driverA, body.pickup) - calculateDistanceKm(driverB, body.pickup)
    )[0];

    // Bước C: Tính giá cước ở Server (bỏ qua mọi giá do client tự gửi lên) và tạo bản ghi chuyến đi
    const quote = calculateQuote(body.pickup, body.destination);
    const ride = {
      id: crypto.randomUUID(),
      userId,
      pickup: body.pickup,
      destination: body.destination,
      driverId: nearestDriver.id,
      distanceKm: quote.distanceKm,
      fare: quote.fare,
      status: 'driver_assigned',
      createdAt: new Date().toISOString()
    };

    // Bước D: Tạo giao dịch thanh toán tương ứng bên Payment Service rồi lưu chuyến đi
    ride.payment = await callInternalService('payment', '/payments', 'POST', {
      rideId: ride.id,
      amount: ride.fare,
      method: body.method
    });

    await store.insert(ride);
    sendJson(res, 200, { ...ride, driver: nearestDriver });
    return true;
  }

  // 3. Tra cứu lịch sử chuyến đi theo `userId` (Khách hàng) hoặc `driverId` (Tài xế)
  //    Có kiểm tra chống IDOR và bảo vệ thông tin tài khoản đã đăng ký khi gọi không kèm Token
  if (req.method === 'GET' && requestUrl.pathname === '/rides') {
    const driverId = (requestUrl.searchParams.get('driverId') || '').trim();
    const userId = (requestUrl.searchParams.get('userId') || '').trim();
    if (!driverId && !userId) {
      throw new HttpError(400, 'Vui lòng cung cấp userId để tra cứu danh sách chuyến đi');
    }

    const hasAuthHeader = Boolean(req.headers.authorization);
    if (hasAuthHeader) {
      const actor = requireAuth(req);
      if (driverId && actor.role !== 'admin' && !(actor.role === 'driver' && actor.driverId === driverId)) {
        throw new HttpError(403, 'Bạn không có quyền xem danh sách chuyến của tài xế khác');
      }
      if (!driverId && userId && actor.role !== 'admin' && actor.id !== userId) {
        throw new HttpError(403, 'Bạn không có quyền xem lịch sử chuyến của người dùng khác');
      }
    } else if (viaGateway) {
      // Nếu tra cứu theo tài khoản đã đăng ký (có số điện thoại) mà thiếu Token -> bắt đăng nhập (401)
      if (!driverId && userId) {
        let targetUser = null;
        try {
          targetUser = await callInternalService('user', '/users/' + encodeURIComponent(userId));
        } catch {
          targetUser = null;
        }
        if (targetUser && (targetUser.phone || targetUser.username)) {
          throw new HttpError(401, 'Vui lòng đăng nhập để xem lịch sử chuyến đi của tài khoản này');
        }
      } else if (driverId && process.env.STRICT_AUTH === '1') {
        throw new HttpError(401, 'Vui lòng đăng nhập tài khoản tài xế');
      }
    }

    const list = driverId
      ? await store.filterByField('driverId', driverId)
      : await store.filterByField('userId', userId);
    const driverById = await resolveDriversMap(list);

    // Đảo ngược mảng để chuyến mới nhất hiển thị lên đầu; che `userId` nếu tra theo driverId không token
    const enriched = [...list].reverse().map(ride => {
      const driver = sanitizeDriverForRide(driverById.get(ride.driverId) || null);
      if (viaGateway && !hasAuthHeader && driverId) {
        const { userId: _hiddenUserId, ...publicRide } = ride;
        return { ...publicRide, driver };
      }
      return { ...ride, driver };
    });
    sendJson(res, 200, enriched);
    return true;
  }

  // 4. Xem chi tiết 1 chuyến đi theo id (chống IDOR khi người dùng gửi kèm Token)
  if (req.method === 'GET' && parts[0] === 'rides' && parts[1] && !parts[2]) {
    const ride = await store.findById(parts[1]);
    if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');

    if (req.headers.authorization) {
      const actor = requireAuth(req);
      const isAllowed =
        actor.role === 'admin' ||
        actor.id === ride.userId ||
        (actor.role === 'driver' && actor.driverId === ride.driverId);
      if (!isAllowed) {
        throw new HttpError(403, 'Bạn không có quyền xem chuyến đi này');
      }
    }

    const driver = await callInternalService('driver', '/drivers/' + encodeURIComponent(ride.driverId));
    sendJson(res, 200, { ...ride, driver: sanitizeDriverForRide(driver) });
    return true;
  }

  // 5. Cập nhật vòng đời chuyến đi: driver_assigned -> in_progress -> completed (hoặc cancelled từ driver_assigned)
  if (req.method === 'PATCH' && parts[0] === 'rides' && parts[1] && parts[2] === 'status') {
    const actor = requireAuth(req, ['customer', 'driver', 'admin']);
    const nextStatus = typeof body.status === 'string' ? body.status.trim() : '';
    if (!['in_progress', 'completed', 'cancelled'].includes(nextStatus)) {
      throw new HttpError(400, 'Trạng thái chuyến đi không hợp lệ');
    }

    const rideId = parts[1];
    if (inFlightRideUpdates.has(rideId)) {
      throw new HttpError(409, 'Chuyến đi đang được xử lý, vui lòng chờ giây lát');
    }

    inFlightRideUpdates.add(rideId);
    try {
      const ride = await store.findById(rideId);
      if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');
      if (!['driver_assigned', 'in_progress'].includes(ride.status)) {
        throw new HttpError(400, 'Không thể chuyển trạng thái chuyến đi đã kết thúc');
      }
      if (nextStatus === 'in_progress' && ride.status !== 'driver_assigned') {
        throw new HttpError(400, 'Chỉ có thể bắt đầu chuyến đang chờ tài xế');
      }
      if (nextStatus === 'completed' && ride.status !== 'in_progress') {
        throw new HttpError(400, 'Chỉ có thể hoàn thành chuyến đang thực hiện');
      }
      if (nextStatus === 'cancelled' && ride.status === 'in_progress' && actor.role !== 'admin') {
        throw new HttpError(400, 'Không thể hủy chuyến đang thực hiện');
      }

      // Kiểm tra quyền theo vai trò và trạng thái duyệt của tài xế
      const isAssignedDriver = actor.role === 'driver' && actor.driverId === ride.driverId;
      if (nextStatus === 'cancelled') {
        const allowed = actor.role === 'admin' || actor.id === ride.userId || isAssignedDriver;
        if (!allowed) {
          throw new HttpError(403, 'Bạn không có quyền hủy chuyến này');
        }
      } else if (actor.role !== 'admin' && !isAssignedDriver) {
        throw new HttpError(403, 'Chỉ tài xế được gán hoặc quản trị mới được cập nhật chuyến');
      }

      // Tài xế bị khóa hoặc chưa duyệt thì không được thay đổi trạng thái chuyến (kể cả hủy chuyến)
      if (isAssignedDriver) {
        const driverProfile = await callInternalService(
          'driver',
          '/drivers/' + encodeURIComponent(ride.driverId)
        );
        if ((driverProfile.approvalStatus || 'approved') !== 'approved') {
          throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
        }
      }

      // Chặn 1 tài xế chạy 2 chuyến `in_progress` cùng lúc
      if (nextStatus === 'in_progress') {
        const driverRides = await store.filterByField('driverId', ride.driverId);
        const alreadyRunning = driverRides.some(
          other => other.id !== ride.id && other.status === 'in_progress'
        );
        if (alreadyRunning) {
          throw new HttpError(409, 'Tài xế đang thực hiện một chuyến khác, vui lòng hoàn thành trước');
        }
      }

      // Tự động đồng bộ trạng thái thanh toán bên Payment Service:
      //   - Hoàn thành chuyến tiền mặt (`cash`) -> `paid` (đã thu tiền)
      //   - Hủy chuyến chưa thu (`pay_on_arrival`) -> `cancelled`
      //   - Hủy chuyến trả trước (`demo`, `paid`) -> `refunded` (hoàn tiền giả lập)
      let updatedPayment = ride.payment;
      if (
        nextStatus === 'completed' &&
        ride.payment?.id &&
        ride.payment.method === 'cash' &&
        ride.payment.status !== 'paid'
      ) {
        updatedPayment = await callInternalService(
          'payment',
          '/payments/' + encodeURIComponent(ride.payment.id),
          'PATCH',
          { status: 'paid' }
        );
      } else if (nextStatus === 'cancelled' && ride.payment?.id) {
        if (ride.payment.status === 'pay_on_arrival') {
          updatedPayment = await callInternalService(
            'payment',
            '/payments/' + encodeURIComponent(ride.payment.id),
            'PATCH',
            { status: 'cancelled' }
          );
        } else if (ride.payment.status === 'paid') {
          updatedPayment = await callInternalService(
            'payment',
            '/payments/' + encodeURIComponent(ride.payment.id),
            'PATCH',
            { status: 'refunded' }
          );
        }
      }

      const updatedRide = await store.update(ride.id, current => {
        const next = { ...current, status: nextStatus, payment: updatedPayment };
        const now = new Date().toISOString();
        if (nextStatus === 'in_progress') next.startedAt = now;
        if (nextStatus === 'completed') next.completedAt = now;
        if (nextStatus === 'cancelled') next.cancelledAt = now;
        return next;
      });

      const driver = await callInternalService('driver', '/drivers/' + encodeURIComponent(ride.driverId)).catch(
        () => null
      );
      sendJson(res, 200, { ...updatedRide, driver });
      return true;
    } finally {
      inFlightRideUpdates.delete(rideId);
    }
  }

  return false;
}

// Bảng chọn bộ xử lý theo tên microservice đang chạy
const routeHandlers = {
  user: handleUserRoutes,
  driver: handleDriverRoutes,
  payment: handlePaymentRoutes,
  ride: handleRideRoutes
};

// ==================== 4. HTTP SERVER CHÍNH ====================

const server = http.createServer(async (req, res) => {
  const startTime = Date.now();
  const requestUrl = new URL(req.url, 'http://localhost');
  const parts = requestUrl.pathname.split('/').filter(Boolean);

  res.on('finish', () => {
    if (requestUrl.pathname !== '/health') {
      console.log(
        `[${serviceName}] ${req.method} ${requestUrl.pathname} -> ${res.statusCode} (${Date.now() - startTime}ms)`
      );
    }
  });

  try {
    // 1. Endpoint kiểm tra sức khỏe dịch vụ (không yêu cầu INTERNAL_TOKEN)
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      try {
        await store.ping();
        return sendJson(res, 200, { service: serviceName, status: 'ok', storage: store.mode });
      } catch {
        return sendJson(res, 503, { service: serviceName, status: 'error', storage: store.mode });
      }
    }

    // 2. Bảo vệ nội bộ: nếu có cấu hình INTERNAL_TOKEN thì chỉ chấp nhận request từ Gateway/service hợp lệ
    if (INTERNAL_TOKEN && req.headers['x-internal-token'] !== INTERNAL_TOKEN) {
      throw new HttpError(403, 'Truy cập bị từ chối (dịch vụ nội bộ)');
    }

    // 3. Đọc JSON body (nếu không phải GET/HEAD)
    const rawBody = ['GET', 'HEAD'].includes(req.method) ? '' : await readBody(req);
    const body = ['GET', 'HEAD'].includes(req.method) ? {} : parseJsonBody(rawBody);

    // 4. Chuyển sang hàm xử lý của đúng microservice đang chạy
    const handled = await routeHandlers[serviceName](req, res, requestUrl, parts, body);
    if (!handled) {
      return sendJson(res, 404, { error: 'Not found' });
    }
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message });
    }
    if (err && err.code === '23505') {
      return sendJson(res, 409, { error: 'Dữ liệu đã tồn tại trong hệ thống' });
    }
    console.error(`[${serviceName}] Unexpected error:`, err);
    return sendJson(res, 500, { error: 'Lỗi nội bộ dịch vụ' });
  }
});

// ==================== 5. KHỞI ĐỘNG & TẮT AN TOÀN ====================

async function startServiceServer() {
  await store.init();
  const port = Number(process.env.PORT || 3001);
  server.listen(port, '0.0.0.0', () => console.log(`${serviceName} listening on ${port} (${store.mode})`));
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    store.close().catch(() => {}).finally(() => process.exit());
  });
}

startServiceServer().catch(err => {
  console.error(`Failed to start ${serviceName} service:`, err);
  process.exit(1);
});
