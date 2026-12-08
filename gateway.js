const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createPlaceSearch } = require('./places');
const searchPlaces = createPlaceSearch();

const MAX_BODY_BYTES = 10000;
const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 10000);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 15000);
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN || '').trim();

const cleanUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

const serviceUrls = {
  user: cleanUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: cleanUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: cleanUrl(process.env.PAYMENT_URL, 'http://localhost:3003'),
  ride: cleanUrl(process.env.RIDE_URL, 'http://localhost:3004')
};

const apiRoutes = {
  users: serviceUrls.user,
  drivers: serviceUrls.driver,
  rides: serviceUrls.ride,
  quote: serviceUrls.ride
};

const staticFiles = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' }
};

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

async function checkServicesHealth() {
  const results = await Promise.all(
    Object.entries(serviceUrls).map(async ([name, base]) => {
      try {
        const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          return [name, 'error', data.storage || 'unknown'];
        }
        return [name, data.status === 'ok' ? 'ok' : 'error', data.storage || 'unknown'];
      } catch {
        return [name, 'unreachable', 'unknown'];
      }
    })
  );

  const services = {};
  const storage = {};
  for (const [name, status, mode] of results) {
    services[name] = status;
    storage[name] = mode;
  }

  const allOk = Object.values(services).every(status => status === 'ok');
  return { status: allOk ? 'ok' : 'degraded', gateway: 'ok', services, storage };
}

const server = http.createServer(async (req, res) => {
  const start = Date.now();
  const u = new URL(req.url, 'http://localhost');

  res.on('finish', () => {
    if (u.pathname.startsWith('/api/') || u.pathname === '/health') {
      console.log(`[gateway] ${req.method} ${u.pathname} -> ${res.statusCode} (${Date.now() - start}ms)`);
    }
  });

  try {
    if (u.pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { service: 'gateway', status: 'ok' });
    }

    if (u.pathname === '/api/health' && req.method === 'GET') {
      const health = await checkServicesHealth();
      return sendJson(res, health.status === 'ok' ? 200 : 503, health);
    }

    if (['/api/places', '/api/places/reverse'].includes(u.pathname)) {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return sendJson(res, 405, { error: 'Chỉ hỗ trợ tra cứu địa điểm bằng GET' });
      }
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once('close', onClose);
      try {
        const result = u.pathname === '/api/places/reverse'
          ? await searchPlaces.reverse(u.searchParams, { signal: controller.signal })
          : await searchPlaces(u.searchParams, { signal: controller.signal, queued: true });
        if (!res.destroyed) sendJson(res, 200, result);
      } catch (error) {
        if (!res.destroyed) {
          if (error.status === 429) res.setHeader('retry-after', '1');
          sendJson(res, error.status || 502, { error: error.message });
        }
      } finally {
        res.removeListener('close', onClose);
      }
      return;
    }

    if (u.pathname.startsWith('/api/')) {
      const key = u.pathname.split('/')[2];
      const base = apiRoutes[key];
      if (!base) {
        return sendJson(res, 404, { error: 'Đường dẫn API không tồn tại' });
      }

      const raw = ['GET', 'HEAD'].includes(req.method) ? '' : await readBody(req);
      const headers = { 'content-type': 'application/json' };
      if (INTERNAL_TOKEN) {
        headers['x-internal-token'] = INTERNAL_TOKEN;
      }

      let upstream;
      try {
        upstream = await fetch(base + u.pathname.slice(4) + u.search, {
          method: req.method,
          headers,
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw,
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        });
      } catch {
        throw new GatewayError(502, 'Không kết nối được dịch vụ');
      }

      res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(await upstream.text());
    }

    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    const asset = staticFiles[u.pathname];
    if (!asset) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }

    res.writeHead(200, { 'content-type': asset.type });
    fs.createReadStream(path.join(__dirname, 'public', asset.file)).pipe(res);
  } catch (e) {
    if (e instanceof GatewayError) {
      return sendJson(res, e.status, { error: e.message });
    }
    sendJson(res, 502, { error: 'Không kết nối được dịch vụ' });
  }
});

server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('Gateway listening'));
