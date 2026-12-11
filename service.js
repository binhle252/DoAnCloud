/*
 * FILE NÀY LÀM GÌ?
 *   Cả 4 Microservice (user, driver, payment, ride) đều chạy chung từ 1 file này.
 *   Khi khởi động bằng `node service.js <tên_service>` (hoặc qua boot.js):
 *     - Biến `serviceName` sẽ nhận giá trị 'user' | 'driver' | 'payment' | 'ride'.
 *     - Mỗi tiến trình chỉ mở kho dữ liệu (`store`) và các API thuộc đúng service đó.
 *
 * BỐ CỤC FILE:
 *   1. Cấu hình, hằng số State Machine & dữ liệu mẫu
 *   2. Các hàm hỗ trợ dùng chung (callInternalService có Event Log thật, nội suy xe mô phỏng, kiểm tra quyền)
 *   3. 4 hàm xử lý route tương ứng 4 Microservice:
 *        - handleUserRoutes
 *        - handleDriverRoutes
 *        - handlePaymentRoutes
 *        - handleRideRoutes
 *   4. HTTP Server chính (chuyển tiếp x-request-id & kiểm tra INTERNAL_TOKEN)
 *   5. Khởi động & tắt an toàn
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { createStore } = require('./storage.js');
const {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  publicUser
} = require('./auth.js');
const { createRouteService, calculateDistanceKm, interpolateAlongPolyline } = require('./routing.js');
const { createUserRoutes } = require('./services/user.js');
const { createDriverRoutes } = require('./services/driver.js');
const { createPaymentRoutes } = require('./services/payment.js');
const { createRideRoutes } = require('./services/ride.js');

// ==================== 1. CẤU HÌNH, STATE MACHINE & DỮ LIỆU MẪU ====================

const MAX_BODY_BYTES = 10000;
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 12000);
const OFFER_TIMEOUT_MS = Number(process.env.OFFER_TIMEOUT_MS || 45000);
const DRIVER_LOCATION_COOLDOWN_MS =
  process.env.DRIVER_LOCATION_COOLDOWN_MS !== undefined
    ? Number(process.env.DRIVER_LOCATION_COOLDOWN_MS)
    : 5000;
const SIM_SPEED_MULTIPLIER = Number(process.env.SIM_SPEED_MULTIPLIER || 10);
const DEMO_AUTO_ACCEPT = process.env.DEMO_AUTO_ACCEPT === '1';
const DEMO_AUTO_ACCEPT_DELAY_MS = Number(process.env.DEMO_AUTO_ACCEPT_DELAY_MS || 4000);
const MAX_RIDE_DISTANCE_KM = Number(process.env.MAX_RIDE_DISTANCE_KM || 50);
const MAX_DRIVER_MATCH_RADIUS_KM = Number(process.env.MAX_DRIVER_MATCH_RADIUS_KM || 15);
const DEMO_SPAWN = process.env.DEMO_SPAWN !== '0';

// Khóa kênh nội bộ: bắt buộc có. Nếu thiếu biến môi trường, tự sinh token ngẫu nhiên cho
// phiên này — hệ thống không bao giờ chạy "không khóa" (kẻ ngoài gọi thẳng cổng 3001-3004 sẽ bị 403).
// Lưu ý: các dịch vụ gọi nhau cần CHUNG một INTERNAL_TOKEN (npm start tự sinh chung cho 5 tiến trình).
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN || '').trim() || crypto.randomBytes(24).toString('hex');
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const _adminPassRaw = (process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_PASSWORD = _adminPassRaw || 'admin';
if (
  !_adminPassRaw &&
  (Boolean(process.env.DYNO) || process.env.REQUIRE_POSTGRES === '1' || process.env.NODE_ENV === 'production')
) {
  console.warn(
    '[security] ADMIN_PASSWORD chưa đặt -> đang dùng mật khẩu demo mặc định. ' +
      'Khuyến nghị đặt biến môi trường ADMIN_PASSWORD riêng khi vận hành thực tế.'
  );
}
const serviceName = process.argv[2];

if ((process.env.INTERNAL_TOKEN || '').trim() === '') {
  console.warn(
    `[${serviceName}] INTERNAL_TOKEN chưa đặt -> sinh token ngẫu nhiên cho phiên này. ` +
      'Các dịch vụ cần chung một INTERNAL_TOKEN (npm start tự lo; Docker/Heroku phải đặt biến môi trường).'
  );
}


const normalizeBaseUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

// Máy trạng thái Chuyến đi (Single Source of Truth)
const RIDE_TRANSITIONS = {
  SEARCHING: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['ARRIVED', 'CANCELLED'],
  ARRIVED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: []
};

// Máy trạng thái Thanh toán (Single Source of Truth)
const PAYMENT_TRANSITIONS = {
  PENDING: ['CAPTURED', 'CANCELLED'],
  AUTHORIZED: ['CAPTURED', 'REFUNDED'],
  CAPTURED: [],
  REFUNDED: [],
  CANCELLED: []
};

const ACTIVE_RIDE_STATUSES = new Set(['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS']);
const DRIVER_BUSY_STATUSES = new Set(['ASSIGNED', 'ARRIVED', 'IN_PROGRESS']);

const routeService = createRouteService();

const defaults = {
  user: [
    {
      id: 'demo-customer',
      name: 'Nguyễn Văn Khách',
      phone: '0911111111',
      role: 'customer',
      passwordHash: hashPassword('123456', 'cloudride-salt-customer')
    },
    {
      id: 'demo-driver-d1',
      name: 'Nguyễn Minh',
      phone: '0922222222',
      role: 'driver',
      driverId: 'd1',
      passwordHash: hashPassword('123456', 'cloudride-salt-driver-d1')
    },
    {
      id: 'demo-driver-d2',
      name: 'Trần An',
      phone: '0922222223',
      role: 'driver',
      driverId: 'd2',
      passwordHash: hashPassword('123456', 'cloudride-salt-driver-d2')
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
      approvalStatus: 'approved',
      isOnline: true
    },
    {
      id: 'd2',
      name: 'Trần An',
      vehicle: 'Yamaha Grande',
      plate: '59-B2 456.78',
      lat: 10.768,
      lng: 106.688,
      approvalStatus: 'approved',
      isOnline: true
    },
    {
      id: 'd3',
      name: 'Lê Quốc Bảo',
      vehicle: 'Honda Air Blade',
      plate: '59-C3 789.01',
      lat: 10.732,
      lng: 106.721,
      approvalStatus: 'pending',
      isOnline: false
    }
  ]
};

if (!defaults[serviceName]) throw Error('Unknown service');

const store = createStore(serviceName, defaults[serviceName]);

const urls = {
  user: normalizeBaseUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: normalizeBaseUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: normalizeBaseUrl(process.env.PAYMENT_URL, 'http://localhost:3003'),
  ride: normalizeBaseUrl(process.env.RIDE_URL, 'http://localhost:3004')
};

// Khóa theo mã chuyến/thanh toán giúp chống xử lý trùng khi 2 yêu cầu cập nhật sát nhau
const inFlightRideUpdates = new Set();
const inFlightPaymentUpdates = new Set();

// ==================== 2. HÀM HỖ TRỢ DÙNG CHUNG ====================

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const hasControlChars = text => /[\x00-\x1F\x7F]/.test(text);
const normalizePlate = plate => String(plate || '').trim().replace(/\s+/g, ' ').toUpperCase();

function sanitizePublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    role: user.role || 'customer'
  };
}

function normalizeDriver(driver) {
  if (!driver) return null;
  const approvalStatus = driver.approvalStatus || 'approved';
  const isOnline =
    typeof driver.isOnline === 'boolean' ? driver.isOnline : approvalStatus === 'approved';
  return {
    ...driver,
    approvalStatus,
    isOnline: approvalStatus === 'approved' ? isOnline : false
  };
}

function sanitizeDriverForRide(driver) {
  if (!driver) return null;
  const normalized = normalizeDriver(driver);
  const { note: _ignored, ...safe } = normalized;
  return safe;
}

function createEventRecord({ requestId, source, target, method = '', path = '', action, status = 200, durationMs = 0, detail = '' }) {
  return {
    id: 'ev-' + crypto.randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    requestId: requestId || 'internal',
    source,
    target,
    method,
    path,
    action,
    status,
    durationMs,
    detail
  };
}

/**
 * Gọi HTTP từ service này sang service khác, truyền `x-request-id`
 * và ghi lại độ trễ + trạng thái thật nếu có truyền `eventCollector`.
 */
async function callInternalService(
  targetService,
  pathname,
  method = 'GET',
  body,
  authHeader,
  requestId = '',
  eventCollector = null,
  actionName = ''
) {
  const headers = { 'content-type': 'application/json' };
  if (INTERNAL_TOKEN) {
    headers['x-internal-token'] = INTERNAL_TOKEN;
  }
  if (authHeader) {
    headers.authorization = authHeader;
  }
  if (requestId) {
    headers['x-request-id'] = requestId;
  }

  const startedAt = Date.now();
  let response;
  try {
    response = await fetch(urls[targetService] + pathname, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    });
  } catch {
    const durationMs = Date.now() - startedAt;
    if (Array.isArray(eventCollector)) {
      eventCollector.push(
        createEventRecord({
          requestId,
          source: serviceName,
          target: targetService,
          method,
          path: pathname,
          action: actionName || `${method} ${pathname}`,
          status: 503,
          durationMs,
          detail: `Không kết nối được ${targetService} service`
        })
      );
    }
    throw new HttpError(503, `Không kết nối được ${targetService} service`);
  }

  const durationMs = Date.now() - startedAt;
  let data = {};
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : {};
  } catch {
    if (Array.isArray(eventCollector)) {
      eventCollector.push(
        createEventRecord({
          requestId,
          source: serviceName,
          target: targetService,
          method,
          path: pathname,
          action: actionName || `${method} ${pathname}`,
          status: 502,
          durationMs,
          detail: `Phản hồi không hợp lệ từ ${targetService} service`
        })
      );
    }
    throw new HttpError(502, `Phản hồi từ ${targetService} service không hợp lệ`);
  }

  if (Array.isArray(eventCollector)) {
    eventCollector.push(
      createEventRecord({
        requestId,
        source: serviceName,
        target: targetService,
        method,
        path: pathname,
        action: actionName || `${method} ${pathname}`,
        status: response.status,
        durationMs,
        detail: response.ok ? 'Thành công' : data.error || `HTTP ${response.status}`
      })
    );
  }

  if (!response.ok) {
    throw new HttpError(response.status, data.error || `Lỗi từ ${targetService} service`);
  }
  return data;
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

function calculateFareFromDistance(distanceKm) {
  const km = Math.max(0.5, Number(distanceKm) || 0.5);
  return Math.ceil((12000 + km * 7000) / 1000) * 1000;
}

async function calculateQuoteFromRoute(pickup, destination) {
  const route = await routeService.getRoute(pickup, destination);
  return {
    distanceKm: route.distanceKm,
    durationMin: route.durationMin,
    fare: calculateFareFromDistance(route.distanceKm),
    geometry: route.coordinates,
    routeSource: route.source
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

function sendJson(res, status, data, requestId = '') {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (requestId) headers['x-request-id'] = requestId;
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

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

/**
 * Tính vị trí mô phỏng duy nhất trên server dựa trên thời gian thực nhân SIM_SPEED_MULTIPLIER,
 * giúp cả màn hình Khách và Tài xế luôn thấy đúng cùng một vị trí xe và ETA.
 */
function computeSimulatedDriverPos(ride, driver = null) {
  if (!ride) return null;

  if (ride.status === 'ASSIGNED' && ride.assignedAt) {
    const route = ride.approachRoute;
    const coords =
      Array.isArray(route?.coordinates) && route.coordinates.length >= 2
        ? route.coordinates
        : driver && isValidPoint(driver)
          ? [
              [driver.lat, driver.lng],
              [ride.pickup.lat, ride.pickup.lng]
            ]
          : [[ride.pickup.lat, ride.pickup.lng]];
    const totalSec = Math.max(20, (Number(route?.durationMin) || 3) * 60);
    const elapsedSec = Math.max(0, (Date.now() - Date.parse(ride.assignedAt)) / 1000) * SIM_SPEED_MULTIPLIER;
    const progress = Math.min(0.95, elapsedSec / totalSec);
    const pos = interpolateAlongPolyline(coords, progress) || ride.pickup;
    const totalKm = Math.max(0.2, Number(route?.distanceKm) || calculateDistanceKm(pos, ride.pickup));
    const remainingKm = Number(Math.max(0.1, totalKm * (1 - progress)).toFixed(2));
    const remainingMin = Math.max(1, Math.ceil(((Number(route?.durationMin) || 2) * (1 - progress))));
    return { lat: pos.lat, lng: pos.lng, progress: Number(progress.toFixed(2)), remainingKm, remainingMin, phase: 'to_pickup' };
  }

  if (ride.status === 'ARRIVED') {
    return { lat: ride.pickup.lat, lng: ride.pickup.lng, progress: 1, remainingKm: 0, remainingMin: 0, phase: 'at_pickup' };
  }

  if (ride.status === 'IN_PROGRESS' && ride.startedAt) {
    const coords =
      Array.isArray(ride.routeGeometry) && ride.routeGeometry.length >= 2
        ? ride.routeGeometry
        : [
            [ride.pickup.lat, ride.pickup.lng],
            [ride.destination.lat, ride.destination.lng]
          ];
    const totalSec = Math.max(30, (Number(ride.durationMin) || 5) * 60);
    const elapsedSec = Math.max(0, (Date.now() - Date.parse(ride.startedAt)) / 1000) * SIM_SPEED_MULTIPLIER;
    const progress = Math.min(0.95, elapsedSec / totalSec);
    const pos = interpolateAlongPolyline(coords, progress) || ride.pickup;
    const totalKm = Math.max(0.2, Number(ride.distanceKm) || 1);
    const remainingKm = Number(Math.max(0.1, totalKm * (1 - progress)).toFixed(2));
    const remainingMin = Math.max(1, Math.ceil((Number(ride.durationMin) || 5) * (1 - progress)));
    return { lat: pos.lat, lng: pos.lng, progress: Number(progress.toFixed(2)), remainingKm, remainingMin, phase: 'to_destination' };
  }

  if (ride.status === 'COMPLETED') {
    return { lat: ride.destination.lat, lng: ride.destination.lng, progress: 1, remainingKm: 0, remainingMin: 0, phase: 'completed' };
  }

  if (driver && isValidPoint(driver)) {
    const distKm = Number(calculateDistanceKm(driver, ride.pickup).toFixed(2));
    const etaMin = Math.max(1, Math.ceil((distKm / 25) * 60));
    return { lat: driver.lat, lng: driver.lng, progress: 0, remainingKm: distKm, remainingMin: etaMin, phase: ride.status.toLowerCase() };
  }

  return null;
}

async function resolveDriversMap(rides, requestId = '') {
  const allDrivers = await callInternalService('driver', '/drivers', 'GET', undefined, undefined, requestId);
  const map = new Map(allDrivers.map(driver => [driver.id, driver]));

  const targetIds = [
    ...new Set(
      rides
        .flatMap(ride => [ride.driverId, ride.offeredDriverId])
        .filter(id => id && !map.has(id))
    )
  ];
  await Promise.all(
    targetIds.map(async id => {
      try {
        const driver = await callInternalService(
          'driver',
          '/drivers/' + encodeURIComponent(id),
          'GET',
          undefined,
          undefined,
          requestId
        );
        if (driver) map.set(id, driver);
      } catch {
        // Nếu tài xế không còn tồn tại thì để null
      }
    })
  );
  return map;
}

// ==================== 3. KẾT NỐI ROUTE CỦA 4 MICROSERVICE ====================

const sharedContext = {
  crypto,
  store,
  HttpError,
  sendJson,
  requireAuth,
  callInternalService,
  hasControlChars,
  normalizePlate,
  sanitizePublicUser,
  normalizeDriver,
  sanitizeDriverForRide,
  createEventRecord,
  isValidPoint,
  isSamePoint,
  calculateQuoteFromRoute,
  calculateDistanceKm,
  routeService,
  createUserAuthToken,
  computeSimulatedDriverPos,
  resolveDriversMap,
  hashPassword,
  verifyPassword,
  publicUser,
  inFlightRideUpdates,
  inFlightPaymentUpdates,
  constants: {
    RIDE_TRANSITIONS,
    PAYMENT_TRANSITIONS,
    ACTIVE_RIDE_STATUSES,
    DRIVER_BUSY_STATUSES,
    OFFER_TIMEOUT_MS,
    DRIVER_LOCATION_COOLDOWN_MS,
    DEMO_AUTO_ACCEPT,
    DEMO_AUTO_ACCEPT_DELAY_MS,
    MAX_RIDE_DISTANCE_KM,
    MAX_DRIVER_MATCH_RADIUS_KM,
    DEMO_SPAWN
  }
};

const routeHandlers = {
  user: createUserRoutes(sharedContext),
  driver: createDriverRoutes(sharedContext),
  payment: createPaymentRoutes(sharedContext),
  ride: createRideRoutes(sharedContext)
};

// ==================== 4. HTTP SERVER CHÍNH ====================

const server = http.createServer(async (req, res) => {
  const startTime = Date.now();
  const requestUrl = new URL(req.url, 'http://localhost');
  const parts = requestUrl.pathname.split('/').filter(Boolean);
  const requestId =
    (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) || '';

  res.on('finish', () => {
    if (requestUrl.pathname !== '/health') {
      console.log(
        `[${serviceName}]${requestId ? ` [${requestId}]` : ''} ${req.method} ${requestUrl.pathname} -> ${res.statusCode} (${Date.now() - startTime}ms)`
      );
    }
  });

  try {
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      try {
        await store.ping();
        return sendJson(res, 200, { service: serviceName, status: 'ok', storage: store.mode }, requestId);
      } catch {
        return sendJson(res, 503, { service: serviceName, status: 'error', storage: store.mode }, requestId);
      }
    }

    if (INTERNAL_TOKEN && req.headers['x-internal-token'] !== INTERNAL_TOKEN) {
      throw new HttpError(403, 'Truy cập bị từ chối (dịch vụ nội bộ)');
    }

    const rawBody = ['GET', 'HEAD'].includes(req.method) ? '' : await readBody(req);
    const body = ['GET', 'HEAD'].includes(req.method) ? {} : parseJsonBody(rawBody);

    const handled = await routeHandlers[serviceName](req, res, requestUrl, parts, body, requestId);
    if (!handled) {
      return sendJson(res, 404, { error: 'Not found' }, requestId);
    }
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message }, requestId);
    }
    if (err && err.code === '23505') {
      return sendJson(res, 409, { error: 'Dữ liệu đã tồn tại trong hệ thống' }, requestId);
    }
    console.error(`[${serviceName}] Unexpected error:`, err);
    return sendJson(res, 500, { error: 'Lỗi nội bộ dịch vụ' }, requestId);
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
