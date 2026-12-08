const http = require('node:http');
const crypto = require('node:crypto');
const { createStore } = require('./storage.js');

const MAX_BODY_BYTES = 10000;
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 12000);
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN || '').trim();
const name = process.argv[2];

const cleanUrl = (val, fallback) => (val || fallback).trim().replace(/\/+$/, '');

const defaults = {
  user: [],
  ride: [],
  payment: [],
  driver: [
    { id: 'd1', name: 'Nguyễn Minh', vehicle: 'Honda Vision', plate: '59-A1 234.56', lat: 10.7805, lng: 106.6951 },
    { id: 'd2', name: 'Trần An', vehicle: 'Yamaha Grande', plate: '59-B2 456.78', lat: 10.768, lng: 106.688 }
  ]
};

if (!defaults[name]) throw Error('Unknown service');

const store = createStore(name, defaults[name]);

const urls = {
  user: cleanUrl(process.env.USER_URL, 'http://localhost:3001'),
  driver: cleanUrl(process.env.DRIVER_URL, 'http://localhost:3002'),
  payment: cleanUrl(process.env.PAYMENT_URL, 'http://localhost:3003')
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function call(service, pathname, method = 'GET', body) {
  const headers = { 'content-type': 'application/json' };
  if (INTERNAL_TOKEN) {
    headers['x-internal-token'] = INTERNAL_TOKEN;
  }

  let r;
  try {
    r = await fetch(urls[service] + pathname, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    });
  } catch {
    throw new HttpError(503, `Không kết nối được ${service} service`);
  }

  let data = {};
  try {
    const text = await r.text();
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(502, `Phản hồi từ ${service} service không hợp lệ`);
  }

  if (!r.ok) {
    throw new HttpError(r.status, data.error || `Lỗi từ ${service} service`);
  }
  return data;
}

function distance(a, b) {
  const rad = x => (x * Math.PI) / 180;
  const dlat = rad(b.lat - a.lat);
  const dlng = rad(b.lng - a.lng);
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dlng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function isValidPoint(p) {
  return (
    p &&
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lng) <= 180
  );
}

function isSamePoint(a, b) {
  return a.lat === b.lat && a.lng === b.lng;
}

function calculateQuote(pickup, destination) {
  const km = Math.max(0.5, distance(pickup, destination) * 1.25);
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
  } catch (e) {
    if (e instanceof HttpError) throw e;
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

const server = http.createServer(async (req, res) => {
  const start = Date.now();
  const u = new URL(req.url, 'http://localhost');
  const parts = u.pathname.split('/').filter(Boolean);

  res.on('finish', () => {
    if (u.pathname !== '/health') {
      console.log(`[${name}] ${req.method} ${u.pathname} -> ${res.statusCode} (${Date.now() - start}ms)`);
    }
  });

  try {
    if (u.pathname === '/health' && req.method === 'GET') {
      try {
        await store.ping();
        return sendJson(res, 200, { service: name, status: 'ok', storage: store.mode });
      } catch {
        return sendJson(res, 503, { service: name, status: 'error', storage: store.mode });
      }
    }

    if (INTERNAL_TOKEN && req.headers['x-internal-token'] !== INTERNAL_TOKEN) {
      throw new HttpError(403, 'Truy cập bị từ chối (dịch vụ nội bộ)');
    }

    const raw = ['GET', 'HEAD'].includes(req.method) ? '' : await readBody(req);
    const body = ['GET', 'HEAD'].includes(req.method) ? {} : parseJsonBody(raw);

    if (name === 'user' && req.method === 'POST' && u.pathname === '/users') {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80) {
        throw new HttpError(400, 'Vui lòng nhập tên hợp lệ');
      }
      const user = await store.insert({ id: crypto.randomUUID(), name: body.name.trim() });
      return sendJson(res, 200, user);
    }

    if (name === 'user' && req.method === 'GET' && parts[0] === 'users' && parts[1]) {
      const user = await store.findById(parts[1]);
      if (!user) throw new HttpError(404, 'Không tìm thấy người dùng');
      return sendJson(res, 200, user);
    }

    if (name === 'driver' && req.method === 'GET' && u.pathname === '/drivers') {
      return sendJson(res, 200, await store.list());
    }

    if (name === 'driver' && req.method === 'GET' && parts[0] === 'drivers' && parts[1]) {
      const driver = await store.findById(parts[1]);
      if (!driver) throw new HttpError(404, 'Không tìm thấy tài xế');
      return sendJson(res, 200, driver);
    }

    if (name === 'payment' && req.method === 'POST' && u.pathname === '/payments') {
      if (
        typeof body.rideId !== 'string' ||
        !body.rideId.trim() ||
        !Number.isInteger(body.amount) ||
        body.amount < 0 ||
        !['cash', 'demo'].includes(body.method)
      ) {
        throw new HttpError(400, 'Thanh toán không hợp lệ');
      }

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
      return sendJson(res, 200, payment);
    }

    if (name === 'ride' && req.method === 'POST' && u.pathname === '/quote') {
      if (!isValidPoint(body.pickup) || !isValidPoint(body.destination)) {
        throw new HttpError(400, 'Tọa độ không hợp lệ');
      }
      if (isSamePoint(body.pickup, body.destination)) {
        throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
      }
      return sendJson(res, 200, calculateQuote(body.pickup, body.destination));
    }

    if (name === 'ride' && req.method === 'POST' && u.pathname === '/rides') {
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
      await call('user', '/users/' + encodeURIComponent(userId));

      const drivers = await call('driver', '/drivers');
      if (!Array.isArray(drivers) || !drivers.length) {
        throw new HttpError(503, 'Không có tài xế');
      }

      const driver = [...drivers].sort((a, b) => distance(a, body.pickup) - distance(b, body.pickup))[0];
      const quote = calculateQuote(body.pickup, body.destination);
      const ride = {
        id: crypto.randomUUID(),
        userId,
        pickup: body.pickup,
        destination: body.destination,
        driverId: driver.id,
        distanceKm: quote.distanceKm,
        fare: quote.fare,
        status: 'driver_assigned',
        createdAt: new Date().toISOString()
      };

      const payment = await call('payment', '/payments', 'POST', {
        rideId: ride.id,
        amount: ride.fare,
        method: body.method
      });

      ride.payment = payment;
      await store.insert(ride);
      return sendJson(res, 200, { ...ride, driver });
    }

    if (name === 'ride' && req.method === 'GET' && u.pathname === '/rides') {
      const userId = (u.searchParams.get('userId') || '').trim();
      if (!userId) {
        throw new HttpError(400, 'Vui lòng cung cấp userId để tra cứu danh sách chuyến đi');
      }
      const list = await store.filterByField('userId', userId);
      const drivers = await call('driver', '/drivers');
      const driverById = new Map(drivers.map(d => [d.id, d]));
      const enriched = [...list]
        .reverse()
        .map(ride => ({ ...ride, driver: driverById.get(ride.driverId) || null }));
      return sendJson(res, 200, enriched);
    }

    if (name === 'ride' && req.method === 'GET' && parts[0] === 'rides' && parts[1]) {
      const ride = await store.findById(parts[1]);
      if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');
      const driver = await call('driver', '/drivers/' + encodeURIComponent(ride.driverId));
      return sendJson(res, 200, { ...ride, driver });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof HttpError) {
      return sendJson(res, e.status, { error: e.message });
    }
    return sendJson(res, 500, { error: e.message || 'Lỗi nội bộ dịch vụ' });
  }
});

async function main() {
  await store.init();
  const port = Number(process.env.PORT || 3001);
  server.listen(port, '0.0.0.0', () => console.log(`${name} listening on ${port} (${store.mode})`));
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    store.close().catch(() => {}).finally(() => process.exit());
  });
}

main().catch(err => {
  console.error(`Failed to start ${name} service:`, err);
  process.exit(1);
});
