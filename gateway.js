/*
 * FILE NÀY LÀM GÌ?
 *   Đóng vai trò là API Gateway — cổng vào DUY NHẤT của hệ thống CloudRide (cổng 3000).
 *   Mọi yêu cầu từ trình duyệt đều đi qua file này:
 *     1. /health và /api/health      -> Kiểm tra Gateway và 4 microservice có đang sống không.
 *     2. /api/places*                -> Tra cứu tên/địa chỉ bản đồ qua places.js (Photon).
 *     3. /api/auth, /users, /drivers,
 *        /rides, /quote              -> Chuyển tiếp (proxy) sang đúng microservice tương ứng,
 *                                       kèm `x-internal-token` để chứng minh gọi từ nội bộ.
 *     4. /, /app.js, /portal.js, /style.css -> Trả các file giao diện trong thư mục `public/`.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createPlaceSearch } = require('./places');

const searchPlaces = createPlaceSearch();

// ==================== 1. CẤU HÌNH CỔNG, ĐỊNH TUYẾN & FILE TĨNH ====================

const MAX_BODY_BYTES = 10000;
const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 10000);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 15000);

// Token nội bộ dùng để Gateway chứng thực với 4 microservice (tránh gọi thẳng từ ngoài)
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN || '').trim();
// Cho phép tắt nút "Vào nhanh" trên môi trường thực tế bằng biến ENABLE_DEMO_LOGIN=false
const ENABLE_DEMO_LOGIN = process.env.ENABLE_DEMO_LOGIN !== 'false';

const normalizeBaseUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

// Địa chỉ của 4 microservice (lấy từ biến môi trường khi chạy Docker/Cloud, hoặc localhost khi chạy thử)
const serviceUrls = {
  user: normalizeBaseUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: normalizeBaseUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: normalizeBaseUrl(process.env.PAYMENT_URL, 'http://localhost:3003'),
  ride: normalizeBaseUrl(process.env.RIDE_URL, 'http://localhost:3004')
};

// Bảng ánh xạ từ phần đầu đường dẫn `/api/<nhóm>` sang dịch vụ xử lý tương ứng
const apiRoutes = {
  auth: serviceUrls.user,
  users: serviceUrls.user,
  drivers: serviceUrls.driver,
  rides: serviceUrls.ride,
  quote: serviceUrls.ride
};

// Danh sách các file giao diện được phép tải trực tiếp từ thư mục `public/`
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

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// Đọc dữ liệu body từ client gửi lên và chặn nếu vượt quá MAX_BODY_BYTES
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

/**
 * Hỏi song song `/health` của cả 4 microservice (User, Driver, Payment, Ride).
 * Nếu cả 4 đều trả về `ok` -> toàn hệ thống là `ok` (HTTP 200).
 * Nếu ít nhất 1 dịch vụ lỗi hoặc tắt -> `degraded` (HTTP 503).
 */
async function checkServicesHealth() {
  const results = await Promise.all(
    Object.entries(serviceUrls).map(async ([serviceName, baseUrl]) => {
      try {
        const response = await fetch(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          return [serviceName, 'error', data.storage || 'unknown'];
        }
        return [serviceName, data.status === 'ok' ? 'ok' : 'error', data.storage || 'unknown'];
      } catch {
        return [serviceName, 'unreachable', 'unknown'];
      }
    })
  );

  const services = {};
  const storage = {};
  for (const [serviceName, status, mode] of results) {
    services[serviceName] = status;
    storage[serviceName] = mode;
  }

  const allOk = Object.values(services).every(status => status === 'ok');
  return { status: allOk ? 'ok' : 'degraded', gateway: 'ok', services, storage };
}

// ==================== 4. CÁC HÀM XỬ LÝ TỪNG NHÓM ROUTE ====================

/**
 * Xử lý tìm kiếm địa điểm (`/api/places`) và tra ngược địa chỉ từ tọa độ (`/api/places/reverse`).
 * Nếu trình duyệt ngắt kết nối giữa chừng (ví dụ người dùng gõ tiếp chữ mới),
 * Gateway sẽ hủy luôn request đang gọi sang Photon qua AbortController.
 */
async function handlePlaceLookup(req, res, requestUrl) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    return sendJson(res, 405, { error: 'Chỉ hỗ trợ tra cứu địa điểm bằng GET' });
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once('close', onClose);

  try {
    const result =
      requestUrl.pathname === '/api/places/reverse'
        ? await searchPlaces.reverse(requestUrl.searchParams, { signal: controller.signal })
        : await searchPlaces(requestUrl.searchParams, { signal: controller.signal, queued: true });
    if (!res.destroyed) sendJson(res, 200, result);
  } catch (error) {
    if (!res.destroyed) {
      if (error.status === 429) res.setHeader('retry-after', '1');
      sendJson(res, error.status || 502, { error: error.message });
    }
  } finally {
    res.removeListener('close', onClose);
  }
}

/**
 * Chuyển tiếp mọi yêu cầu `/api/*` tới đúng microservice chịu trách nhiệm.
 * Ví dụ: `POST /api/rides` -> cắt bỏ `/api` -> gửi `POST http://ride-service:3004/rides`.
 */
async function proxyApiRequest(req, res, requestUrl) {
  const routeKey = requestUrl.pathname.split('/')[2];
  const baseUrl = apiRoutes[routeKey];
  if (!baseUrl) {
    return sendJson(res, 404, { error: 'Đường dẫn API không tồn tại' });
  }

  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const rawBody = hasBody ? await readBody(req) : '';

  // Gắn token nội bộ (nếu có), đánh dấu gọi từ Gateway và chuyển tiếp token người dùng
  const headers = {
    'content-type': 'application/json',
    'x-via-gateway': '1'
  };
  if (INTERNAL_TOKEN) {
    headers['x-internal-token'] = INTERNAL_TOKEN;
  }
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.trim()) {
    headers.authorization = req.headers.authorization.trim();
  }

  let upstream;
  try {
    // requestUrl.pathname.slice(4) giúp chuyển "/api/rides/123" thành "/rides/123"
    upstream = await fetch(baseUrl + requestUrl.pathname.slice(4) + requestUrl.search, {
      method: req.method,
      headers,
      body: hasBody ? rawBody : undefined,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch {
    throw new GatewayError(502, 'Không kết nối được dịch vụ');
  }

  res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8' });
  return res.end(await upstream.text());
}

// ==================== 5. MÁY CHỦ HTTP CHÍNH CỦA GATEWAY ====================

const server = http.createServer(async (req, res) => {
  const startTime = Date.now();
  const requestUrl = new URL(req.url, 'http://localhost');

  // Ghi log thời gian phản hồi của các request API / health để dễ theo dõi khi chạy
  res.on('finish', () => {
    if (requestUrl.pathname.startsWith('/api/') || requestUrl.pathname === '/health') {
      console.log(
        `[gateway] ${req.method} ${requestUrl.pathname} -> ${res.statusCode} (${Date.now() - startTime}ms)`
      );
    }
  });

  try {
    // 1. Kiểm tra riêng Gateway (dùng cho Docker / K8s liveness probe)
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { service: 'gateway', status: 'ok' });
    }

    // 2. Kiểm tra cả 4 microservice phía sau
    if (requestUrl.pathname === '/api/health' && req.method === 'GET') {
      const health = await checkServicesHealth();
      return sendJson(res, health.status === 'ok' ? 200 : 503, health);
    }

    // 2b. Trả cấu hình giao diện công khai (ẩn/hiện nút Vào nhanh mẫu)
    if (requestUrl.pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { demoLoginEnabled: ENABLE_DEMO_LOGIN });
    }

    // 3. Tra cứu địa điểm trên bản đồ OpenStreetMap / Photon
    if (['/api/places', '/api/places/reverse'].includes(requestUrl.pathname)) {
      return await handlePlaceLookup(req, res, requestUrl);
    }

    // 4. Các đường dẫn API nghiệp vụ (/api/auth, /api/users, /api/drivers, /api/rides, /api/quote)
    if (requestUrl.pathname.startsWith('/api/')) {
      return await proxyApiRequest(req, res, requestUrl);
    }

    // 5. Tránh trình duyệt báo lỗi 404 vì thiếu biểu tượng tab (favicon)
    if (requestUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    // 6. Phục vụ các file giao diện web trong thư mục `public/`
    const asset = staticFiles[requestUrl.pathname];
    if (!asset) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }

    res.writeHead(200, { 'content-type': asset.type });
    fs.createReadStream(path.join(__dirname, 'public', asset.file)).pipe(res);
  } catch (err) {
    if (err instanceof GatewayError) {
      return sendJson(res, err.status, { error: err.message });
    }
    sendJson(res, 502, { error: 'Không kết nối được dịch vụ' });
  }
});

server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('Gateway listening'));
