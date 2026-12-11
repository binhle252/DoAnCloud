/*
 * FILE NÀY LÀM GÌ?
 *   Đóng vai trò là API Gateway — cổng vào DUY NHẤT của hệ thống CloudRide (cổng 3000).
 *   Mọi yêu cầu từ trình duyệt đều đi qua file này:
 *     1. /health và /api/health      -> Kiểm tra Gateway và 4 microservice (kèm độ trễ ms).
 *     2. /api/places*                -> Tra cứu tên/địa chỉ bản đồ qua places.js (Photon).
 *     3. /api/route                  -> Tính lộ trình đường phố thực tế qua routing.js (OSRM).
 *     4. /api/auth, /users, /drivers,
 *        /rides, /quote, /admin      -> Chuyển tiếp sang microservice tương ứng,
 *                                       kèm `x-internal-token` và `x-request-id`.
 *     5. /, /app.js, /portal.js, /style.css -> Trả các file giao diện trong thư mục `public/`.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createPlaceSearch } = require('./places');
const { createRouteService } = require('./routing');
const { verifyToken } = require('./auth');

const searchPlaces = createPlaceSearch();
const routeService = createRouteService();

// ==================== 1. CẤU HÌNH CỔNG, ĐỊNH TUYẾN & FILE TĨNH ====================

const MAX_BODY_BYTES = 10000;
const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 10000);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 15000);

// Khóa kênh nội bộ: bắt buộc có — nếu thiếu biến môi trường, tự sinh token ngẫu nhiên
// cho phiên này để Gateway không bao giờ chuyển tiếp request "không khóa".
// Gateway và 4 service cần CHUNG một INTERNAL_TOKEN (npm start tự sinh chung).
const INTERNAL_TOKEN =
  (process.env.INTERNAL_TOKEN || '').trim() || crypto.randomBytes(24).toString('hex');
if ((process.env.INTERNAL_TOKEN || '').trim() === '') {
  console.warn(
    '[gateway] INTERNAL_TOKEN chưa đặt -> sinh token ngẫu nhiên cho phiên này. ' +
      'Gateway và 4 service cần chung một INTERNAL_TOKEN (npm start tự lo; Docker/Heroku phải đặt biến môi trường).'
  );
}
const ENABLE_DEMO_LOGIN = process.env.ENABLE_DEMO_LOGIN !== 'false';

const normalizeBaseUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

const serviceUrls = {
  user: normalizeBaseUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: normalizeBaseUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: normalizeBaseUrl(process.env.PAYMENT_URL, 'http://localhost:3003'),
  ride: normalizeBaseUrl(process.env.RIDE_URL, 'http://localhost:3004')
};

const apiRoutes = {
  auth: serviceUrls.user,
  users: serviceUrls.user,
  drivers: serviceUrls.driver,
  rides: serviceUrls.ride,
  quote: serviceUrls.ride,
  admin: serviceUrls.ride
};

const staticFiles = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/portal.js': { file: 'portal.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' }
};

// ==================== 2. HÀM TIỆN ÍCH XỬ LÝ LỖI & HTTP ====================

class GatewayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data, requestId) {
  const headers = { 'content-type': 'application/json; charset=utf-8', ...securityHeaders };
  if (requestId) headers['x-request-id'] = requestId;
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

// Security headers mặc định cho mọi phản hồi của Gateway (kể cả file tĩnh)
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  // Cho phép script từ unpkg (Leaflet) và ảnh tile OpenStreetMap; chặn mọi nguồn khác
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' https://unpkg.com 'unsafe-inline'; img-src 'self' data: https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://unpkg.com; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
};

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new GatewayError(413, 'Dữ liệu quá lớn');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ==================== 3. KIỂM TRA SỨC KHỎE TOÀN HỆ THỐNG ====================

async function checkServicesHealth() {
  const results = await Promise.all(
    Object.entries(serviceUrls).map(async ([serviceName, baseUrl]) => {
      const started = Date.now();
      try {
        const response = await fetch(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
        });
        const latencyMs = Date.now() - started;
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          return [serviceName, 'error', data.storage || 'unknown', latencyMs];
        }
        return [serviceName, data.status === 'ok' ? 'ok' : 'error', data.storage || 'unknown', latencyMs];
      } catch {
        return [serviceName, 'unreachable', 'unknown', Date.now() - started];
      }
    })
  );

  const services = {};
  const storage = {};
  const latencies = {};
  for (const [serviceName, status, mode, latencyMs] of results) {
    services[serviceName] = status;
    storage[serviceName] = mode;
    latencies[serviceName] = latencyMs;
  }

  const allOk = Object.values(services).every(status => status === 'ok');
  return {
    status: allOk ? 'ok' : 'degraded',
    gateway: 'ok',
    checkedAt: new Date().toISOString(),
    services,
    storage,
    latencies
  };
}

// ==================== 4. CÁC HÀM XỬ LÝ TỪNG NHÓM ROUTE ====================

// Giới hạn tốc độ nhẹ trong bộ nhớ cho các điểm chuyển tiếp công khai (Photon/OSRM bên ngoài)
// để một IP không thể làm cạn hạn mức API của cả hệ thống.
const RATE_WINDOW_MS = 60_000;
const RELAY_RATE_MAX = Number(process.env.RELAY_RATE_LIMIT_MAX || 60);
const relayHits = new Map(); // ip -> { count, windowStart }

function hitRelayRateLimit(ip) {
  if (!ip || RELAY_RATE_MAX <= 0) return false;
  const now = Date.now();
  const bucket = relayHits.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    relayHits.set(ip, { count: 1, windowStart: now });
    if (relayHits.size > 5000) {
      for (const [k, v] of relayHits) {
        if (now - v.windowStart >= RATE_WINDOW_MS) relayHits.delete(k);
      }
    }
    return false;
  }
  bucket.count += 1;
  return bucket.count > RELAY_RATE_MAX;
}

function getIpOf(req) {
  const fwd = req.headers['x-forwarded-for'];
  const first = typeof fwd === 'string' ? fwd.split(',')[0].trim() : '';
  return first || req.socket?.remoteAddress || '';
}

async function handlePlaceLookup(req, res, requestUrl, requestId) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    return sendJson(res, 405, { error: 'Chỉ hỗ trợ tra cứu địa điểm bằng GET' }, requestId);
  }
  if (hitRelayRateLimit(getIpOf(req))) {
    return sendJson(res, 429, { error: 'Bạn tra cứu quá nhiều lần, vui lòng chờ một phút' }, requestId);
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once('close', onClose);

  try {
    const result =
      requestUrl.pathname === '/api/places/reverse'
        ? await searchPlaces.reverse(requestUrl.searchParams, { signal: controller.signal })
        : await searchPlaces(requestUrl.searchParams, { signal: controller.signal, queued: true });
    if (!res.destroyed) sendJson(res, 200, result, requestId);
  } catch (error) {
    if (!res.destroyed) {
      if (error.status === 429) res.setHeader('retry-after', '1');
      sendJson(res, error.status || 502, { error: error.message }, requestId);
    }
  } finally {
    res.removeListener('close', onClose);
  }
}

async function handleRouteLookup(req, res, requestUrl, requestId) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    return sendJson(res, 405, { error: 'Chỉ hỗ trợ lấy tuyến đường bằng GET' }, requestId);
  }
  if (hitRelayRateLimit(getIpOf(req))) {
    return sendJson(res, 429, { error: 'Bạn tra cứu quá nhiều lần, vui lòng chờ một phút' }, requestId);
  }

  const fromLat = Number(requestUrl.searchParams.get('fromLat'));
  const fromLng = Number(requestUrl.searchParams.get('fromLng'));
  const toLat = Number(requestUrl.searchParams.get('toLat'));
  const toLng = Number(requestUrl.searchParams.get('toLng'));
  const coordsOk =
    [fromLat, fromLng, toLat, toLng].every(Number.isFinite) &&
    Math.abs(fromLat) <= 90 &&
    Math.abs(toLat) <= 90 &&
    Math.abs(fromLng) <= 180 &&
    Math.abs(toLng) <= 180;

  if (!coordsOk) {
    return sendJson(res, 400, { error: 'Tọa độ tuyến đường không hợp lệ' }, requestId);
  }

  const route = await routeService.getRoute({ lat: fromLat, lng: fromLng }, { lat: toLat, lng: toLng });
  return sendJson(res, 200, route, requestId);
}

async function proxyApiRequest(req, res, requestUrl, requestId) {
  const routeKey = requestUrl.pathname.split('/')[2];
  const baseUrl = apiRoutes[routeKey];
  if (!baseUrl) {
    return sendJson(res, 404, { error: 'Đường dẫn API không tồn tại' }, requestId);
  }

  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const rawBody = hasBody ? await readBody(req) : '';

  const headers = {
    'content-type': 'application/json',
    'x-via-gateway': '1',
    'x-request-id': requestId
  };
  if (INTERNAL_TOKEN) {
    headers['x-internal-token'] = INTERNAL_TOKEN;
  }
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.trim()) {
    headers.authorization = req.headers.authorization.trim();
  }

  let upstream;
  try {
    upstream = await fetch(baseUrl + requestUrl.pathname.slice(4) + requestUrl.search, {
      method: req.method,
      headers,
      body: hasBody ? rawBody : undefined,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch {
    throw new GatewayError(502, 'Không kết nối được dịch vụ');
  }

  res.writeHead(upstream.status, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId
  });
  return res.end(await upstream.text());
}

// ==================== 5. MÁY CHỦ HTTP CHÍNH CỦA GATEWAY ====================

const server = http.createServer(async (req, res) => {
  const startTime = Date.now();
  const requestUrl = new URL(req.url, 'http://localhost');
  // Chỉ tin x-request-id do chính hệ thống sinh (định dạng req-…); người dùng gửi ID tự chế
  // không được phép ghi đè vào nhật ký truy vết.
  const incomingReqId =
    typeof req.headers['x-request-id'] === 'string' && /^req-[A-Za-z0-9-]{1,64}$/.test(req.headers['x-request-id'].trim())
      ? req.headers['x-request-id'].trim()
      : '';
  const requestId = incomingReqId || 'req-' + crypto.randomUUID().slice(0, 8);

  res.on('finish', () => {
    if (requestUrl.pathname.startsWith('/api/') || requestUrl.pathname === '/health') {
      console.log(
        `[gateway] [${requestId}] ${req.method} ${requestUrl.pathname} -> ${res.statusCode} (${Date.now() - startTime}ms)`
      );
    }
  });

  try {
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { service: 'gateway', status: 'ok' }, requestId);
    }

    if (requestUrl.pathname === '/api/health' && req.method === 'GET') {
      const health = await checkServicesHealth();
      const httpStatus = health.status === 'ok' ? 200 : 503;
      // Chỉ admin mới thấy chi tiết topology (services, storage, latencies).
      // Uptime-checker không cần đăng nhập — vẫn nhận được status và checkedAt.
      let isAdmin = false;
      const claims = verifyToken(req.headers.authorization);
      if (claims && claims.role === 'admin') {
        isAdmin = true;
      } else if (typeof req.headers.authorization === 'string' && req.headers.authorization.trim()) {
        try {
          const meRes = await fetch(`${serviceUrls.user}/auth/me`, {
            headers: {
              authorization: req.headers.authorization.trim(),
              'x-internal-token': INTERNAL_TOKEN
            },
            signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
          });
          if (meRes.ok) {
            const meData = await meRes.json().catch(() => null);
            isAdmin = meData?.user?.role === 'admin';
          }
        } catch {
          isAdmin = false;
        }
      }
      if (isAdmin) {
        return sendJson(res, httpStatus, health, requestId);
      }
      return sendJson(res, httpStatus, {
        status: health.status,
        gateway: health.gateway,
        checkedAt: health.checkedAt
      }, requestId);
    }

    if (requestUrl.pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { demoLoginEnabled: ENABLE_DEMO_LOGIN }, requestId);
    }

    if (['/api/places', '/api/places/reverse'].includes(requestUrl.pathname)) {
      return await handlePlaceLookup(req, res, requestUrl, requestId);
    }

    if (requestUrl.pathname === '/api/route') {
      return await handleRouteLookup(req, res, requestUrl, requestId);
    }

    if (requestUrl.pathname.startsWith('/api/')) {
      return await proxyApiRequest(req, res, requestUrl, requestId);
    }

    if (requestUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    const asset = staticFiles[requestUrl.pathname];
    if (!asset) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...securityHeaders });
      return res.end('Not found');
    }

    res.writeHead(200, { 'content-type': asset.type, ...securityHeaders });
    fs.createReadStream(path.join(__dirname, 'public', asset.file)).pipe(res);
  } catch (err) {
    if (err instanceof GatewayError) {
      return sendJson(res, err.status, { error: err.message }, requestId);
    }
    sendJson(res, 502, { error: 'Không kết nối được dịch vụ' }, requestId);
  }
});

server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('Gateway listening'));
