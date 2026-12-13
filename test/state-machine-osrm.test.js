const { suite, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { connectDrivers, prepareCityDrivers } = require('../test-utils/driver-tabs');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { createPlaceSearch } = require('../places.js');

const ROOT_DIR = path.resolve(__dirname, '..');
const INTERNAL_TOKEN = 'test-sm-internal-token';
const AUTH_SECRET = 'test-sm-auth-secret';

const childProcesses = new Set();
const tempDirs = [];
const extraServers = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-sm-'));
  tempDirs.push(dir);
  return dir;
}

async function waitForHttpReady(url, { headers = {}, timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return;
    } catch {
      // Service is still starting up
    }
    await wait(60);
  }
  throw new Error(`Service not ready in time: ${url}`);
}

async function spawnService(service, ports, dataDir, extraEnv = {}) {
  const baseEnv = {
    ...process.env,
    SERVICE: service,
    PORT: String(ports[service]),
    DATA_DIR: path.join(dataDir, service === 'gateway' ? 'gw' : service),
    INTERNAL_TOKEN,
    AUTH_SECRET,
    USER_URL: `http://127.0.0.1:${ports.user}`,
    DRIVER_URL: `http://127.0.0.1:${ports.driver}`,
    PAYMENT_URL: `http://127.0.0.1:${ports.payment}`,
    RIDE_URL: `http://127.0.0.1:${ports.ride}`,
    ...extraEnv
  };

  if (service !== 'gateway') {
    fs.mkdirSync(baseEnv.DATA_DIR, { recursive: true });
  }

  const child = spawn(process.execPath, [path.join(ROOT_DIR, 'boot.js')], {
    cwd: ROOT_DIR,
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  childProcesses.add(child);
  child.on('exit', () => childProcesses.delete(child));

  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString();
  });

  const healthUrl =
    service === 'gateway'
      ? `http://127.0.0.1:${ports.gateway}/health`
      : `http://127.0.0.1:${ports[service]}/health`;

  try {
    await waitForHttpReady(healthUrl);
  } catch (err) {
    throw new Error(`${err.message}\nstderr(${service}): ${stderr}`);
  }
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
  });
  child.kill('SIGTERM');
  await Promise.race([exited, wait(2000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, wait(1000)]);
  }
}

async function startStack(ports, extraEnv = {}, { openDriverTabs = true, cityRoutes = true } = {}) {
  const dataDir = createTempDir();
  if (cityRoutes) prepareCityDrivers(path.join(dataDir, 'driver'));
  const procs = {};
  for (const name of ['user', 'driver', 'payment', 'ride']) {
    procs[name] = await spawnService(name, ports, dataDir, extraEnv);
  }
  procs.gateway = await spawnService('gateway', ports, dataDir, extraEnv);
  if (openDriverTabs) await connectDrivers(`http://127.0.0.1:${ports.gateway}`);
  return {
    baseUrl: `http://127.0.0.1:${ports.gateway}`,
    ports,
    dataDir,
    procs,
    async stop() {
      for (const name of ['gateway', 'ride', 'payment', 'driver', 'user']) {
        await stopChild(procs[name]);
      }
    }
  };
}

async function request(baseUrl, pathname, { method, token, body, headers = {} } = {}) {
  const actualMethod = method || (body !== undefined ? 'POST' : 'GET');
  const reqHeaders = { ...headers };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) reqHeaders['content-type'] = 'application/json';

  const res = await fetch(`${baseUrl}${pathname}`, {
    method: actualMethod,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return [res.status, data, res.headers];
}

after(async () => {
  await Promise.all([...childProcesses].map(stopChild));
  await Promise.all(
    extraServers.map(
      srv =>
        new Promise(resolve => {
          srv.close(() => resolve());
        })
    )
  );
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

suite('CloudRide State Machines, OSRM Routing & Eventual Consistency', () => {
  test('places.js lọc bỏ kết quả khu vực hành chính rộng khi tìm kiếm xuôi', async () => {
    const search = createPlaceSearch({
      minIntervalMs: 0,
      fetchImpl: async url => {
        assert.match(url.toString(), /limit=8/);
        return new Response(
          JSON.stringify({
            features: [
              {
                geometry: { type: 'Point', coordinates: [106.701756, 10.775844] },
                properties: {
                  osm_id: 1973756,
                  osm_key: 'boundary',
                  osm_value: 'administrative',
                  type: 'city',
                  name: 'Thành phố Hồ Chí Minh',
                  city: 'Thành phố Hồ Chí Minh',
                  countrycode: 'VN'
                }
              },
              {
                geometry: { type: 'Point', coordinates: [106.6881, 10.7798] },
                properties: {
                  osm_id: 2999001,
                  osm_key: 'place',
                  osm_value: 'suburb',
                  type: 'district',
                  name: 'Quận 1',
                  city: 'Thành phố Hồ Chí Minh',
                  countrycode: 'VN'
                }
              },
              {
                geometry: { type: 'Point', coordinates: [106.69802, 10.77246] },
                properties: {
                  osm_id: 3001001,
                  osm_key: 'amenity',
                  osm_value: 'marketplace',
                  type: 'house',
                  name: 'Chợ Bến Thành',
                  street: 'Lê Lợi',
                  district: 'Bến Thành',
                  city: 'Thành phố Hồ Chí Minh',
                  countrycode: 'VN'
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const res = await search(new URLSearchParams({ q: 'Thành phố Hồ Chí Minh' }));
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].name, 'Chợ Bến Thành');
  });

  test('OSRM mock route (GET /api/route, POST /api/quote), fallback khi OSRM lỗi, State Machine, Online/Offline & Admin Observability', async () => {
    let osrmShouldFail = false;
    const osrmMock = http.createServer((req, res) => {
      if (osrmShouldFail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ message: 'OSRM down' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'Ok',
          routes: [
            {
              distance: 4250,
              duration: 720,
              geometry: {
                type: 'LineString',
                coordinates: [
                  [106.6951, 10.7805],
                  [106.701, 10.785],
                  [106.71, 10.79]
                ]
              }
            }
          ]
        })
      );
    });
    extraServers.push(osrmMock);
    await new Promise(resolve => osrmMock.listen(0, '127.0.0.1', resolve));
    const osrmPort = osrmMock.address().port;

    const stack = await startStack(
      { gateway: 3280, user: 3281, driver: 3282, payment: 3283, ride: 3284 },
      { OSRM_URL: `http://127.0.0.1:${osrmPort}`, SIM_SPEED_MULTIPLIER: '15' }
    );

    try {
      // 1. Kiểm tra OSRM thật qua /api/route và /api/quote
      const [routeStatus, routeData] = await request(
        stack.baseUrl,
        '/api/route?fromLat=10.7805&fromLng=106.6951&toLat=10.79&toLng=106.71'
      );
      assert.equal(routeStatus, 200);
      assert.equal(routeData.source, 'osrm');
      assert.equal(routeData.distanceKm, 4.25);
      assert.equal(routeData.durationMin, 12);
      assert.deepEqual(routeData.coordinates, [
        [10.7805, 106.6951],
        [10.785, 106.701],
        [10.79, 106.71]
      ]);

      const [quoteStatus, quoteData] = await request(stack.baseUrl, '/api/quote', {
        method: 'POST',
        body: {
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 }
        }
      });
      assert.equal(quoteStatus, 200);
      assert.equal(quoteData.routeSource, 'osrm');
      assert.equal(quoteData.distanceKm, 4.25);
      assert.equal(quoteData.durationMin, 12);
      assert.ok(Array.isArray(quoteData.geometry) && quoteData.geometry.length === 3);

      // Khi OSRM lỗi 500 -> tự rơi về fallback an toàn
      osrmShouldFail = true;
      const [fbStatus, fbData] = await request(
        stack.baseUrl,
        '/api/route?fromLat=10.7805&fromLng=106.6951&toLat=10.791&toLng=106.711'
      );
      assert.equal(fbStatus, 200);
      assert.equal(fbData.source, 'estimated');
      assert.ok(fbData.distanceKm > 0 && fbData.durationMin >= 1);
      assert.equal(fbData.coordinates.length, 2);
      osrmShouldFail = false;

      // 2. Đăng nhập các vai trò mẫu
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476103', password: '123456' }
      });
      const [, d2Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476104', password: '123456' }
      });
      const [, adminAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: 'admin', password: 'admin' }
      });

      // 3. Tài xế d1 tắt trực tuyến -> chuyến gần d1 sẽ mời d2
      const [offStatus, offDriver] = await request(stack.baseUrl, '/api/drivers/d1/availability', {
        method: 'PATCH',
        token: d1Auth.token,
        body: { isOnline: false }
      });
      assert.equal(offStatus, 200);
      assert.equal(offDriver.isOnline, false);

      const [, skippedRide] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'cash'
        }
      });
      assert.equal(skippedRide.status, 'SEARCHING');
      assert.equal(skippedRide.offeredDriver.id, 'd2');
      assert.equal(skippedRide.payment.status, 'PENDING');

      // Hủy chuyến cash trước khi đón -> payment.status === 'CANCELLED'
      const [cancelCashStatus, cancelledCash] = await request(
        stack.baseUrl,
        `/api/rides/${skippedRide.id}/status`,
        {
          method: 'PATCH',
          token: custAuth.token,
          body: { status: 'CANCELLED', reason: 'Đổi ý' }
        }
      );
      assert.equal(cancelCashStatus, 200);
      assert.equal(cancelledCash.status, 'CANCELLED');
      assert.equal(cancelledCash.payment.status, 'CANCELLED');

      // Bật lại d1 trực tuyến
      const [onStatus, onDriver] = await request(stack.baseUrl, '/api/drivers/d1/availability', {
        method: 'PATCH',
        token: d1Auth.token,
        body: { isOnline: true }
      });
      assert.equal(onStatus, 200);
      assert.equal(onDriver.isOnline, true);

      // 4. Đặt chuyến demo gần d1 -> reject chuyển sang d2 -> d2 accept -> state machine + simulatedDriverPos + 409/403
      const [bookDemoStatus, demoRide] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7806, lng: 106.6952 },
          destination: { lat: 10.792, lng: 106.712 },
          method: 'demo'
        }
      });
      assert.equal(bookDemoStatus, 200);
      assert.equal(demoRide.status, 'SEARCHING');
      assert.equal(demoRide.offeredDriver.id, 'd1');
      assert.equal(demoRide.payment.status, 'AUTHORIZED');

      // Broadcast: cả d1 và d2 trong bán kính 5 km đều nhìn thấy cuốc SEARCHING
      const [d1PoolStatus, d1Pool] = await request(stack.baseUrl, '/api/rides?driverId=d1', {
        token: d1Auth.token
      });
      const [d2PoolStatus, d2Pool] = await request(stack.baseUrl, '/api/rides?driverId=d2', {
        token: d2Auth.token
      });
      assert.equal(d1PoolStatus, 200);
      assert.equal(d2PoolStatus, 200);
      assert.ok(d1Pool.some(r => r.id === demoRide.id));
      assert.ok(d2Pool.some(r => r.id === demoRide.id));

      // d1 từ chối -> d1 không còn thấy cuốc này nữa, cuốc vẫn SEARCHING để d2 nhận
      const [rejectStatus, rejectedRide] = await request(
        stack.baseUrl,
        `/api/rides/${demoRide.id}/respond`,
        {
          method: 'POST',
          token: d1Auth.token,
          body: { action: 'reject' }
        }
      );
      assert.equal(rejectStatus, 200);
      assert.equal(rejectedRide.status, 'SEARCHING');
      assert.ok(rejectedRide.rejectedDriverIds.includes('d1'));

      const [, d1PoolAfterReject] = await request(stack.baseUrl, '/api/rides?driverId=d1', {
        token: d1Auth.token
      });
      assert.equal(d1PoolAfterReject.some(r => r.id === demoRide.id), false);

      // d2 chấp nhận -> ASSIGNED + có approachRoute & simulatedDriverPos
      const [acceptStatus, assignedRide] = await request(
        stack.baseUrl,
        `/api/rides/${demoRide.id}/respond`,
        {
          method: 'POST',
          token: d2Auth.token,
          body: { action: 'accept' }
        }
      );
      assert.equal(acceptStatus, 200);
      assert.equal(assignedRide.status, 'ASSIGNED');
      assert.equal(assignedRide.driver.id, 'd2');
      assert.ok(Array.isArray(assignedRide.approachRoute?.coordinates));
      assert.ok(Number.isFinite(assignedRide.simulatedDriverPos?.lat));

      // Ai nhận trước được trước: dùng khách thứ 2 đặt chuyến mới (do custAuth đang có demoRide mở -> 409)
      const [custDupStatus] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: { pickup: { lat: 10.7806, lng: 106.6952 }, destination: { lat: 10.791, lng: 106.711 }, method: 'demo' }
      });
      assert.equal(custDupStatus, 409);

      const [, cust2Auth] = await request(stack.baseUrl, '/api/auth/register', {
        body: { name: 'Khách Thứ Hai', phone: '0911111177', password: 'password123', role: 'customer' }
      });
      const [raceStatus, raceRide] = await request(stack.baseUrl, '/api/rides', {
        token: cust2Auth.token,
        body: {
          pickup: { lat: 10.7806, lng: 106.6952 },
          destination: { lat: 10.791, lng: 106.711 },
          method: 'demo'
        }
      });
      assert.equal(raceStatus, 200);
      const [firstAcceptStatus, firstAccepted] = await request(
        stack.baseUrl,
        `/api/rides/${raceRide.id}/respond`,
        { method: 'POST', token: d1Auth.token, body: { action: 'accept' } }
      );
      assert.equal(firstAcceptStatus, 200);
      assert.equal(firstAccepted.driver.id, 'd1');

      const [secondAcceptStatus] = await request(
        stack.baseUrl,
        `/api/rides/${raceRide.id}/respond`,
        { method: 'POST', token: d2Auth.token, body: { action: 'accept' } }
      );
      assert.equal(secondAcceptStatus, 409);

      // Hủy raceRide để d1 và cust2Auth rảnh cho các bước tiếp theo
      await request(stack.baseUrl, `/api/rides/${raceRide.id}/status`, {
        method: 'PATCH',
        token: d1Auth.token,
        body: { status: 'CANCELLED', reason: 'Dọn chuyến test race' }
      });

      // Nếu tất cả tài xế đều từ chối -> tự động hủy & hoàn tiền REFUNDED
      const [, allRejectRide] = await request(stack.baseUrl, '/api/rides', {
        token: cust2Auth.token,
        body: {
          pickup: { lat: 10.7806, lng: 106.6952 },
          destination: { lat: 10.791, lng: 106.711 },
          method: 'demo'
        }
      });
      // Lúc này d2 đang chạy demoRide nên chỉ còn d1 rảnh -> d1 từ chối là hết người -> tự hủy luôn
      const [allRejStatus, allRejDone] = await request(
        stack.baseUrl,
        `/api/rides/${allRejectRide.id}/respond`,
        { method: 'POST', token: d1Auth.token, body: { action: 'reject' } }
      );
      assert.equal(allRejStatus, 200);
      assert.equal(allRejDone.status, 'CANCELLED');
      assert.equal(allRejDone.cancelledBy, 'system');
      assert.equal(allRejDone.payment.status, 'REFUNDED');

      // Đang chạy chuyến -> d2 cố tình tắt Online phải bị chặn 409
      const [busyOfflineStatus] = await request(stack.baseUrl, '/api/drivers/d2/availability', {
        method: 'PATCH',
        token: d2Auth.token,
        body: { isOnline: false }
      });
      assert.equal(busyOfflineStatus, 409);

      // Nhảy cóc ASSIGNED -> COMPLETED phải trả 409
      const [jumpStatus] = await request(stack.baseUrl, `/api/rides/${demoRide.id}/status`, {
        method: 'PATCH',
        token: d2Auth.token,
        body: { status: 'COMPLETED' }
      });
      assert.equal(jumpStatus, 409);

      // Chuyển chuẩn: ASSIGNED -> ARRIVED -> IN_PROGRESS
      const [arrivedStatus, arrivedRide] = await request(
        stack.baseUrl,
        `/api/rides/${demoRide.id}/status`,
        {
          method: 'PATCH',
          token: d2Auth.token,
          body: { status: 'ARRIVED' }
        }
      );
      assert.equal(arrivedStatus, 200);
      assert.equal(arrivedRide.status, 'ARRIVED');

      const [inProgStatus, inProgRide] = await request(
        stack.baseUrl,
        `/api/rides/${demoRide.id}/status`,
        {
          method: 'PATCH',
          token: d2Auth.token,
          body: { status: 'IN_PROGRESS' }
        }
      );
      assert.equal(inProgStatus, 200);
      assert.equal(inProgRide.status, 'IN_PROGRESS');
      assert.ok(Number.isFinite(inProgRide.simulatedDriverPos?.lat));

      // Ở IN_PROGRESS: khách hủy bị chặn 403
      const [custCancelInProg] = await request(stack.baseUrl, `/api/rides/${demoRide.id}/status`, {
        method: 'PATCH',
        token: custAuth.token,
        body: { status: 'CANCELLED' }
      });
      assert.equal(custCancelInProg, 403);

      // Hoàn thành -> CAPTURED
      const [compStatus, compRide] = await request(stack.baseUrl, `/api/rides/${demoRide.id}/status`, {
        method: 'PATCH',
        token: d2Auth.token,
        body: { status: 'COMPLETED' }
      });
      assert.equal(compStatus, 200);
      assert.equal(compRide.status, 'COMPLETED');
      assert.equal(compRide.payment.status, 'CAPTURED');

      // Đặt chuyến nữa, cho chạy IN_PROGRESS rồi tài xế hủy sự cố -> lưu cancelledBy & REFUNDED
      const [, incidentRide] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7806, lng: 106.6952 },
          destination: { lat: 10.793, lng: 106.713 },
          method: 'demo'
        }
      });
      await request(stack.baseUrl, `/api/rides/${incidentRide.id}/respond`, {
        method: 'POST',
        token: d1Auth.token,
        body: { action: 'accept' }
      });
      await request(stack.baseUrl, `/api/rides/${incidentRide.id}/status`, {
        method: 'PATCH',
        token: d1Auth.token,
        body: { status: 'ARRIVED' }
      });
      await request(stack.baseUrl, `/api/rides/${incidentRide.id}/status`, {
        method: 'PATCH',
        token: d1Auth.token,
        body: { status: 'IN_PROGRESS' }
      });
      const [drvCancelStatus, drvCancelled] = await request(
        stack.baseUrl,
        `/api/rides/${incidentRide.id}/status`,
        {
          method: 'PATCH',
          token: d1Auth.token,
          body: { status: 'CANCELLED', reason: 'Xe gặp sự cố giữa đường' }
        }
      );
      assert.equal(drvCancelStatus, 200);
      assert.equal(drvCancelled.status, 'CANCELLED');
      assert.equal(drvCancelled.cancelledBy, 'driver');
      assert.equal(drvCancelled.cancelReason, 'Xe gặp sự cố giữa đường');
      assert.equal(drvCancelled.payment.status, 'REFUNDED');

      // 5. Kiểm tra Admin Observability (/api/health ẩn chi tiết khi thiếu token, đủ latencies khi là Admin; /api/admin/rides RBAC + Event Log)
      const [pubHealthStatus, pubHealth] = await request(stack.baseUrl, '/api/health');
      assert.equal(pubHealthStatus, 200);
      assert.equal(pubHealth.latencies, undefined);

      const [healthStatus, health] = await request(stack.baseUrl, '/api/health', {
        token: adminAuth.token
      });
      assert.equal(healthStatus, 200);
      assert.ok(health.checkedAt);
      for (const svc of ['user', 'driver', 'payment', 'ride']) {
        assert.equal(typeof health.latencies?.[svc], 'number');
      }

      const [unauthAdmin] = await request(stack.baseUrl, '/api/admin/rides');
      assert.equal(unauthAdmin, 401);

      const [custAdmin] = await request(stack.baseUrl, '/api/admin/rides', {
        token: custAuth.token
      });
      assert.equal(custAdmin, 403);

      const [drvAdmin] = await request(stack.baseUrl, '/api/admin/rides', {
        token: d1Auth.token
      });
      assert.equal(drvAdmin, 403);

      const [adminRidesStatus, adminRides] = await request(stack.baseUrl, '/api/admin/rides', {
        token: adminAuth.token
      });
      assert.equal(adminRidesStatus, 200);
      const targetRide = adminRides.find(r => r.id === demoRide.id);
      assert.ok(targetRide);
      assert.ok(Array.isArray(targetRide.events) && targetRide.events.length >= 2);
      const sampleEvent = targetRide.events.find(e => e.requestId && e.requestId.startsWith('req-'));
      assert.ok(sampleEvent);
      assert.ok(sampleEvent.source && sampleEvent.target && sampleEvent.action);
      assert.equal(typeof sampleEvent.durationMs, 'number');
    } finally {
      await stack.stop();
    }
  });

  const booking = {
    pickup: { lat: 10.7806, lng: 106.6952 },
    destination: { lat: 10.791, lng: 106.711 },
    method: 'demo'
  };
  const localRideEnv = {
    DATABASE_URL: '', REQUIRE_POSTGRES: '0', DYNO: '',
    SINGLE_ACTIVE_RIDE: '1', DEMO_AUTO_ACCEPT: '0', DEMO_SPAWN: '0'
  };

  async function loginToken(stack, phone) {
    const [status, auth] = await request(stack.baseUrl, '/api/auth/login', { body: { phone, password: '123456' } });
    assert.equal(status, 200);
    return auth.token;
  }

  test('Giới hạn theo số đã chuẩn hóa, IP và từng chức năng, tách khách qua Gateway', async t => {
    const ports = { gateway: 18500, user: 18501, driver: 18502, payment: 18503, ride: 18504 };
    const env = {
      ...localRideEnv, DISABLE_OSRM: '1', LOGIN_RATE_LIMIT_MAX: '2', LOGIN_IP_RATE_LIMIT_MAX: '3',
      QUOTE_RATE_LIMIT_MAX: '1', RELAY_RATE_LIMIT_MAX: '1', REGISTER_RATE_LIMIT_MAX: '1',
      ADMIN_PASSWORD: 'admin-test-only', DEMO_PASSWORD: 'demo-test-only'
    };
    const stack = await startStack(ports, env, { openDriverTabs: false });
    t.after(() => stack.stop());
    const { baseUrl } = stack;
    const first = { 'x-forwarded-for': '192.0.2.1', 'x-cloudride-client-ip': '192.0.2.1' };
    const second = { 'x-forwarded-for': '192.0.2.2', 'x-cloudride-client-ip': '192.0.2.2' };
    const login = async (url, phone, headers, password = env.DEMO_PASSWORD) =>
      (await request(url, '/api/auth/login', { body: { phone, password }, headers }))[0];
    assert.equal(await login(baseUrl, '0398.476.100', first), 200);
    assert.equal(await login(baseUrl, '+84398476100', second), 200);
    assert.equal(await login(baseUrl, '0398476100', first), 429);
    assert.equal(await login(baseUrl, '0398476101', second), 429);
    for (const [headers, expected] of [[first, 200], [second, 429]]) {
      assert.equal((await request(baseUrl, '/api/quote', { body: booking, headers }))[0], expected);
      const [registration] = await request(baseUrl, '/api/auth/register', {
        body: { name: 'Test', phone: '0398476113', password: 'unit-test' }, headers
      });
      assert.equal(registration, expected === 200 ? 201 : 429);
      const [lookup] = await request(baseUrl, '/api/places?q=x', { headers });
      assert.equal(lookup, expected === 200 ? 400 : 429);
    }

    // Chỉ Gateway mô phỏng môi trường Heroku. Dữ liệu vẫn nằm trong thư mục tạm.
    const router = await spawnService('gateway', { ...ports, gateway: 18505 }, stack.dataDir, { ...env, DYNO: 'web.1' });
    t.after(() => stopChild(router));
    const viaRouter = 'http://127.0.0.1:18505';
    assert.equal(await login(viaRouter, '0398476101', first), 200);
    assert.equal(await login(viaRouter, '0398476102', first), 200);
    assert.equal(await login(viaRouter, '0398476103', first), 200);
    assert.equal(await login(viaRouter, '0398476104', first), 429);
    assert.equal(await login(viaRouter, '0398476104', second), 200);
    assert.equal(await login(viaRouter, 'admin', second, env.ADMIN_PASSWORD), 200);
    assert.equal((await request(viaRouter, '/api/places?q=x', { headers: first }))[0], 400);
    const sameClient = { 'x-forwarded-for': '192.0.2.2, 192.0.2.1' };
    assert.equal((await request(viaRouter, '/api/places?q=x', { headers: sameClient }))[0], 429);
    assert.equal((await request(viaRouter, '/api/places?q=x', { headers: second }))[0], 400);
  });

  test('Dữ liệu ban đầu có 3 khách, 10 tài xế gần PTIT và chỉ đếm các tài xế đã mở tab', async t => {
    const stack = await startStack(
      { gateway: 3401, user: 3402, driver: 3403, payment: 3404, ride: 3405 },
      { ...localRideEnv, DISABLE_OSRM: '1', MAX_DRIVER_MATCH_RADIUS_KM: '5' },
      { openDriverTabs: false, cityRoutes: false }
    );
    t.after(() => stack.stop());
    const { calculateDistanceKm } = require('../routing');
    const pickup = { lat: 10.84773, lng: 106.78593 };
    const destination = { lat: 10.854, lng: 106.79 };
    const names = ['Sơn', 'Bình', 'Khôi', 'Sơn2', 'Bình2', 'Khôi2', 'test1', 'test2', 'test3', 'test4', 'test5', 'test6', 'test7'];
    const { baseUrl, dataDir } = stack;
    const users = JSON.parse(fs.readFileSync(path.join(dataDir, 'user', 'user.json'), 'utf8'));
    assert.equal(users.length, 14);
    assert.equal(users.filter(u => u.role === 'admin').length, 1);
    const [adminStatus, admin] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    assert.equal(adminStatus, 200);
    const [status, drivers] = await request(baseUrl, '/api/drivers?includeAll=1', { token: admin.token });
    assert.equal(status, 200);
    assert.equal(drivers.length, 10);
    assert.equal(new Set(drivers.map(d => d.plate)).size, 10);
    assert.equal(new Set(drivers.map(d => [d.lat, d.lng].join(','))).size, 10);
    const count = async () => {
      const [status, result] = await request(baseUrl, '/api/quote', { body: { pickup, destination } });
      assert.equal(status, 200);
      return result.nearbyDriverCount;
    };
    assert.equal(await count(), 0);
    const tabs = [];
    for (const [i, name] of names.entries()) {
      const phone = '0398476' + (100 + i);
      const [loginStatus, auth] = await request(baseUrl, '/api/auth/login', { body: { phone, password: '123456' } });
      assert.equal(loginStatus, 200);
      assert.equal(auth.user.name, name);
      assert.equal(auth.user.role, i < 3 ? 'customer' : 'driver');
      if (i < 3) continue;
      const driver = drivers.find(d => d.id === auth.user.driverId);
      assert.equal(driver.name, name);
      assert.equal(driver.approvalStatus, 'approved');
      assert.equal(driver.isOnline, false);
      assert.ok(calculateDistanceKm(pickup, driver) < 0.5);
      const tab = active => request(baseUrl, '/api/drivers/' + driver.id + '/presence', {
        token: auth.token, body: { tabId: 'ptit-' + i, active }
      });
      assert.equal((await tab(true))[0], 200);
      tabs.push(tab);
    }
    assert.equal(await count(), 10);
    await Promise.all(tabs.map(tab => tab(false)));
    assert.equal(await count(), 0);
  });

  async function driverSession(t, port, options = {}) {
    const stack = await startStack(
      { gateway: port, user: port + 1, driver: port + 2, payment: port + 3, ride: port + 4 },
      { ...localRideEnv, DISABLE_OSRM: '1', DEMO_SPAWN: '', MAX_DRIVER_MATCH_RADIUS_KM: '', ...options },
      { openDriverTabs: false }
    );
    t.after(() => stack.stop());
    const driver = await loginToken(stack, '0398476103');
    const customer = await loginToken(stack, '0398476100');
    const api = (path, opts) => request(stack.baseUrl, path, opts);
    const presence = (tabId, active, token = driver) =>
      api('/api/drivers/d1/presence', { token, body: { tabId, active } });
    async function quote(body = booking) {
      const [status, result] = await api('/api/quote', { body });
      assert.equal(status, 200);
      return result;
    }
    return { stack, driver, customer, api, presence, quote };
  }

  test('Nhiều tab chỉ tính một tài xế. Đóng tab cuối sau khi báo giá thì không tạo chuyến hay giữ tiền', async t => {
    const { stack, driver, customer, api, presence, quote } = await driverSession(t, 3386);
    assert.equal((await quote()).nearbyDriverCount, 0);
    assert.equal((await presence('a', true, customer))[0], 403);
    assert.equal((await presence('a', true, await loginToken(stack, '0398476104')))[0], 403);
    assert.equal((await presence('', true))[0], 400);
    assert.equal((await presence('a', true))[0], 200);
    await presence('b', true);
    assert.equal((await quote()).nearbyDriverCount, 1);
    await presence('a', false);
    assert.equal((await quote()).nearbyDriverCount, 1);

    const toggle = isOnline => api('/api/drivers/d1/availability', {
      method: 'PATCH', token: driver, body: { isOnline }
    });
    assert.equal((await toggle(false))[0], 200);
    await presence('b', true);
    assert.equal((await quote()).nearbyDriverCount, 0);
    assert.equal((await toggle(true))[0], 200);
    assert.equal((await quote()).serviceable, true);
    await presence('b', false);
    assert.equal((await presence('b', true))[1].active, false, 'Gói tin đến muộn không mở lại tab đã đóng');
    const empty = await quote();
    assert.equal(empty.serviceable, false);
    assert.equal(empty.nearbyDriverCount, 0);
    const [status, result] = await api('/api/rides', { token: customer, body: booking });
    assert.equal(status, 503);
    assert.equal(result.code, 'NO_NEARBY_DRIVER');
    for (const name of ['ride', 'payment']) {
      const file = path.join(stack.dataDir, name, name + '.json');
      assert.deepEqual(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [], []);
    }
  });

  test('Mất liên lạc với trình duyệt thì tài xế hết hạn, kết nối lại có thể nhận chuyến', async t => {
    const { presence, quote } = await driverSession(t, 3391, { DRIVER_PRESENCE_TTL_MS: '800' });
    await presence('tab', true);
    assert.equal((await quote()).nearbyDriverCount, 1);
    await wait(950);
    assert.equal((await quote()).nearbyDriverCount, 0);
    await presence('tab', true);
    assert.equal((await quote()).nearbyDriverCount, 1);
  });

  test('Bán kính mặc định 5 km, lưu tên địa chỉ và giữ chuyến đã nhận khi tài xế đóng tab', async t => {
    const { driver, customer, api, presence, quote } = await driverSession(t, 3396);
    await presence('first', true);
    const northOfD1 = km => ({ ...booking, pickup: { lat: 10.7805 + km / 6371 * 180 / Math.PI, lng: 106.6951 } });
    const far = await quote(northOfD1(5.01));
    assert.equal(far.matchRadiusKm, 5);
    assert.equal(far.demoSpawnEnabled, false);
    assert.equal(far.serviceable, false);
    assert.equal((await api('/api/rides', { token: customer, body: northOfD1(5.01) }))[0], 503);
    assert.equal((await quote(northOfD1(4.99))).nearbyDriverCount, 1);

    const [created, ride] = await api('/api/rides', {
      token: customer, body: { ...booking, pickupAddress: '  Dinh   Độc Lập ', destinationAddress: 'Chợ Bến Thành' }
    });
    assert.equal(created, 200);
    assert.equal(ride.nearbyDriverCount, 1);
    const list = () => api('/api/rides?driverId=d1', { token: driver });
    const [, offers] = await list();
    assert.equal(offers[0].pickupAddress, 'Dinh Độc Lập');
    assert.equal(offers[0].destinationAddress, 'Chợ Bến Thành');
    const detail = () => api('/api/rides/' + ride.id, { token: customer });
    const accept = () => api('/api/rides/' + ride.id + '/respond', { token: driver, body: { action: 'accept' } });
    await presence('first', false);
    assert.equal((await detail())[1].nearbyDriverCount, 0);
    assert.deepEqual((await list())[1], []);
    assert.equal((await accept())[0], 409);
    await presence('second', true);
    assert.equal((await detail())[1].nearbyDriverCount, 1);
    assert.equal((await accept())[0], 200);
    await presence('second', false);
    assert.equal((await detail())[1].status, 'ASSIGNED');
    await presence('third', true);
    assert.equal((await list())[1][0].id, ride.id);
    assert.equal((await quote()).nearbyDriverCount, 0, 'Tài xế đang bận');
  });

  async function delayedOsrm(beforeReply) {
    const osrm = http.createServer(async (req, res) => {
      await beforeReply(req.url);
      res.end(JSON.stringify({
        routes: [{ distance: 1200, duration: 180, geometry: { coordinates: [[106.6952, 10.7806], [106.711, 10.791]] } }]
      }));
    });
    extraServers.push(osrm);
    await new Promise(resolve => osrm.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${osrm.address().port}`;
  }

  test('Đăng ký đồng thời cùng số điện thoại chỉ tạo một tài khoản và một hồ sơ tài xế', async t => {
    const stack = await startStack(
      { gateway: 3331, user: 3332, driver: 3333, payment: 3334, ride: 3335 },
      { ...localRideEnv, DISABLE_OSRM: '1' }
    );
    t.after(() => stack.stop());
    const register = (phone, plate) => request(stack.baseUrl, '/api/auth/register', {
      body: { role: 'driver', name: 'Tài xế mới', phone, password: '123456', vehicle: 'Vision', plate }
    });
    const results = await Promise.all([
      register('0971234567', '59-T1 111.22'),
      register('+84971234567', '59-T1 222.33')
    ]);
    assert.deepEqual(results.map(([status]) => status).sort(), [201, 409]);
    const users = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'user', 'user.json'), 'utf8'));
    const drivers = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'driver', 'driver.json'), 'utf8'));
    const created = users.filter(u => u.phone === '0971234567');
    assert.equal(created.length, 1);
    assert.deepEqual(drivers.filter(d => d.name === 'Tài xế mới').map(d => d.id), [created[0].driverId]);
  });

  test('Đặt lại sau khi đóng tab và hết hạn tìm xe phải hủy chuyến cũ và hoàn tiền', async t => {
    const stack = await startStack(
      { gateway: 3336, user: 3337, driver: 3338, payment: 3339, ride: 3340 },
      { ...localRideEnv, DISABLE_OSRM: '1', OFFER_TIMEOUT_MS: '250' }
    );
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const book = () => request(stack.baseUrl, '/api/rides', { token, body: booking });
    const [status, first] = await book();
    assert.equal(status, 200);
    await wait(350); // Không có tab nào gọi GET trong thời gian này.
    const [nextStatus, second] = await book();
    assert.equal(nextStatus, 200);
    assert.notEqual(first.id, second.id);
    const rides = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'ride', 'ride.json'), 'utf8'));
    assert.deepEqual(rides.map(r => [r.status, r.payment.status]), [
      ['CANCELLED', 'REFUNDED'], ['SEARCHING', 'AUTHORIZED']
    ]);
  });

  test('Lời mời đã hết hạn không được tự gán khi bật chế độ demo', async t => {
    const stack = await startStack(
      { gateway: 3341, user: 3342, driver: 3343, payment: 3344, ride: 3345 },
      { ...localRideEnv, DISABLE_OSRM: '1', OFFER_TIMEOUT_MS: '200', DEMO_AUTO_ACCEPT: '1', DEMO_AUTO_ACCEPT_DELAY_MS: '60' }
    );
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const [status, ride] = await request(stack.baseUrl, '/api/rides', { token, body: booking });
    assert.equal(status, 200);
    await wait(300);
    const [pollStatus, result] = await request(stack.baseUrl, `/api/rides/${ride.id}`, { token });
    assert.equal(pollStatus, 200);
    assert.equal(result.status, 'CANCELLED');
    assert.equal(result.driverId, null);
    assert.equal(result.payment.status, 'REFUNDED');
  });

  test('OSRM phục hồi sau báo giá ước tính: phải xác nhận giá mới trước khi giữ tiền', async t => {
    let offline = true;
    const osrm = http.createServer((req, res) => {
      if (offline) return res.writeHead(503).end();
      res.end(JSON.stringify({
        routes: [{ distance: 5600, duration: 600, geometry: { coordinates: [[106.6952, 10.7806], [106.711, 10.791]] } }]
      }));
    });
    extraServers.push(osrm);
    await new Promise(resolve => osrm.listen(0, '127.0.0.1', resolve));
    const stack = await startStack(
      { gateway: 3351, user: 3352, driver: 3353, payment: 3354, ride: 3355 },
      { ...localRideEnv, DISABLE_OSRM: '0', OSRM_URL: 'http://127.0.0.1:' + osrm.address().port }
    );
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const quote = () => request(stack.baseUrl, '/api/quote', { body: booking });
    const book = expectedFare => request(stack.baseUrl, '/api/rides', { token, body: { ...booking, expectedFare } });
    const [, estimate] = await quote();
    assert.equal(estimate.routeSource, 'estimated');
    offline = false;
    const [status, result] = await book(estimate.fare);
    assert.equal(status, 409, `Giá khách xem ${estimate.fare}, giá khi đặt ${result.fare}`);
    assert.equal(result.code, 'FARE_CHANGED');
    const [, actual] = await quote();
    assert.notEqual(estimate.fare, actual.fare);
    const [confirmed, ride] = await book(actual.fare);
    assert.equal(confirmed, 200);
    const payments = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'payment', 'payment.json'), 'utf8'));
    assert.deepEqual(payments.map(p => [p.rideId, p.amount]), [[ride.id, actual.fare]]);
  });

  test('Driver ngừng sau khi nhận chuyến: vẫn xem được lịch sử, nhật ký và hủy để hoàn tiền', async t => {
    const stack = await startStack(
      { gateway: 3356, user: 3357, driver: 3358, payment: 3359, ride: 3360 },
      { ...localRideEnv, DISABLE_OSRM: '1' }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const driver = await loginToken(stack, '0398476103');
    const [, admin] = await request(stack.baseUrl, '/api/auth/login', { body: { username: 'admin', password: 'admin' } });
    const [, ride] = await request(stack.baseUrl, '/api/rides', { token: customer, body: booking });
    const path = '/api/rides/' + ride.id;
    const [accepted] = await request(stack.baseUrl, path + '/respond', { token: driver, body: { action: 'accept' } });
    assert.equal(accepted, 200);
    await stopChild(stack.procs.driver);
    const [healthStatus] = await request(stack.baseUrl, '/api/health', { token: admin.token });
    assert.equal(healthStatus, 503);
    const [history, rides] = await request(stack.baseUrl, '/api/rides?userId=' + ride.userId, { token: customer });
    const [logStatus, logs] = await request(stack.baseUrl, '/api/admin/rides', { token: admin.token });
    assert.deepEqual([history, logStatus], [200, 200]);
    assert.equal(rides[0].status, 'ASSIGNED');
    assert.equal(rides[0].driverId, 'd1');
    assert.equal(rides[0].driver, null);
    assert.equal(rides[0].events, undefined);
    assert.ok(logs[0].events.length > 0);
    const [cancelled, result] = await request(stack.baseUrl, path + '/status', {
      token: customer, method: 'PATCH', body: { status: 'CANCELLED' }
    });
    assert.equal(cancelled, 200);
    assert.equal(result.payment.status, 'REFUNDED');
  });

  test('Từ chối khi danh sách tài xế tạm lỗi không được hủy nhầm chuyến đang mở', async t => {
    const stack = await startStack(
      { gateway: 3361, user: 3362, driver: 3363, payment: 3364, ride: 3365 },
      { ...localRideEnv, DISABLE_OSRM: '1' }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const d1 = await loginToken(stack, '0398476103');
    const d2 = await loginToken(stack, '0398476104');
    const [, ride] = await request(stack.baseUrl, '/api/rides', { token: customer, body: booking });
    const path = '/api/rides/' + ride.id;
    await stopChild(stack.procs.driver);
    const stub = http.createServer((req, res) => {
      if (req.url.startsWith('/drivers?')) return res.writeHead(503).end('{}');
      res.end(JSON.stringify({ ...ride.offeredDriver, id: req.url.startsWith('/drivers/d1') ? 'd1' : 'd2' }));
    });
    extraServers.push(stub);
    await new Promise(resolve => stub.listen(stack.ports.driver, '127.0.0.1', resolve));
    const respond = (token, action) => request(stack.baseUrl, path + '/respond', { token, body: { action } });
    const [rejected] = await respond(d1, 'reject');
    const [, waiting] = await request(stack.baseUrl, path, { token: customer });
    assert.deepEqual([rejected, waiting.status, waiting.payment.status], [503, 'SEARCHING', 'AUTHORIZED']);
    const [accepted, result] = await respond(d2, 'accept');
    assert.equal(accepted, 200);
    assert.equal(result.driverId, 'd2');
  });

  const hanoi = {
    pickup: { lat: 21.0285, lng: 105.8542 },
    destination: { lat: 21.0355, lng: 105.8602 },
    method: 'demo'
  };

  test('Lời mời cũ không cho phép tài xế đã đi xa nhận chuyến ngoài bán kính', async t => {
    const stack = await startStack(
      { gateway: 3366, user: 3367, driver: 3368, payment: 3369, ride: 3370 },
      { ...localRideEnv, DISABLE_OSRM: '1', DRIVER_LOCATION_COOLDOWN_MS: '0' }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const d1 = await loginToken(stack, '0398476103');
    const [code, ride] = await request(stack.baseUrl, '/api/rides', { token: customer, body: booking });
    assert.equal(code, 200);
    assert.ok(ride.candidateDriverIds.includes('d1'));
    const move = body => request(stack.baseUrl, '/api/drivers/d1/location', { method: 'PATCH', token: d1, body });
    const respond = action => request(stack.baseUrl, '/api/rides/' + ride.id + '/respond', { token: d1, body: { action } });
    assert.equal((await move(hanoi.pickup))[0], 200);
    const [listStatus, pool] = await request(stack.baseUrl, '/api/rides?driverId=d1', { token: d1 });
    assert.equal(listStatus, 200);
    const [accept] = await respond('accept');
    assert.deepEqual({ visible: pool.some(r => r.id === ride.id), accept }, { visible: false, accept: 403 });
    assert.equal((await respond('reject'))[0], 403);
    assert.equal((await move(booking.pickup))[0], 200);
    assert.equal((await respond('accept'))[0], 200);
    assert.equal((await move(hanoi.pickup))[0], 409);
    const [, profile] = await request(stack.baseUrl, '/api/drivers/d1', { token: d1 });
    assert.equal(profile.lat, booking.pickup.lat);
    const [cancel] = await request(stack.baseUrl, '/api/rides/' + ride.id + '/status', {
      method: 'PATCH', token: customer, body: { status: 'CANCELLED' }
    });
    assert.equal(cancel, 200);
    assert.equal((await move(hanoi.pickup))[0], 200);
  });

  test('DEMO_SPAWN không kéo tài xế đang được mời sang thành phố khác', async t => {
    const stack = await startStack(
      { gateway: 3371, user: 3372, driver: 3373, payment: 3374, ride: 3375 },
      { ...localRideEnv, DISABLE_OSRM: '1', DEMO_SPAWN: '1' }
    );
    t.after(() => stack.stop());
    const first = await loginToken(stack, '0398476100');
    const [, second] = await request(stack.baseUrl, '/api/auth/register', {
      body: { name: 'Khách Hà Nội', phone: '0911111177', password: 'password123', role: 'customer' }
    });
    const [created, ride] = await request(stack.baseUrl, '/api/rides', { token: first, body: booking });
    assert.equal(created, 200);
    const [, quote] = await request(stack.baseUrl, '/api/quote', { body: hanoi });
    const bookFar = () => request(stack.baseUrl, '/api/rides', { token: second.token, body: hanoi });
    const [far] = await bookFar();
    const [, original] = await request(stack.baseUrl, '/api/rides/' + ride.id, { token: first });
    assert.deepEqual([quote.serviceable, far, original.offeredDriver.lat], [false, 503, ride.offeredDriver.lat]);
    const [cancel] = await request(stack.baseUrl, '/api/rides/' + ride.id + '/status', {
      method: 'PATCH', token: first, body: { status: 'CANCELLED' }
    });
    assert.equal(cancel, 200);
    const [retry, next] = await bookFar();
    assert.equal(retry, 200);
    assert.ok(Math.abs(next.offeredDriver.lat - hanoi.pickup.lat) < 0.02);
  });

  test('Payment chậm rồi lỗi: giữ xe tại vùng đón trong lúc chờ và giải phóng khi đặt thất bại', async t => {
    let notify, resume;
    const waiting = new Promise(resolve => { notify = resolve; });
    const release = new Promise(resolve => { resume = resolve; });
    const payment = http.createServer(async (req, res) => {
      notify();
      await release;
      res.writeHead(503).end('{}');
    });
    extraServers.push(payment);
    await new Promise(resolve => payment.listen(0, '127.0.0.1', resolve));
    const stack = await startStack(
      { gateway: 3376, user: 3377, driver: 3378, payment: 3379, ride: 3380 },
      { ...localRideEnv, DISABLE_OSRM: '1', DEMO_SPAWN: '1', PAYMENT_URL: 'http://127.0.0.1:' + payment.address().port }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const pending = request(stack.baseUrl, '/api/rides', { token: customer, body: booking });
    const quoteFar = () => request(stack.baseUrl, '/api/quote', { body: hanoi });
    try {
      await Promise.race([waiting, pending.then(() => assert.fail('Yêu cầu chưa tới Payment'))]);
      assert.equal((await quoteFar())[1].serviceable, false);
    } finally {
      resume();
    }
    assert.equal((await pending)[0], 503);
    assert.equal((await quoteFar())[1].demoSpawnWillTrigger, true);
    const [, history] = await request(stack.baseUrl, '/api/rides?userId=user1', { token: customer });
    assert.deepEqual(history, []);
  });

  test('Trong lúc nhận chuyến, không thể tắt trực tuyến, đổi vị trí, nhận trùng hoặc hủy xen ngang', async t => {
    // Tạm dừng đúng lúc Ride tính đường từ vị trí d1 đến điểm đón.
    let notify, resume;
    const calculating = new Promise(resolve => { notify = resolve; });
    const release = new Promise(resolve => { resume = resolve; });
    const osrmUrl = await delayedOsrm(async url => {
      if (url.includes('106.6951,10.7805;')) {
        notify();
        await release;
      }
    });
    const stack = await startStack(
      { gateway: 3346, user: 3347, driver: 3348, payment: 3349, ride: 3350 },
      { ...localRideEnv, DISABLE_OSRM: '0', OSRM_URL: osrmUrl }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const d1 = await loginToken(stack, '0398476103');
    const d2 = await loginToken(stack, '0398476104');
    const [status, ride] = await request(stack.baseUrl, '/api/rides', { token: customer, body: booking });
    assert.equal(status, 200);
    const accept = token => request(stack.baseUrl, `/api/rides/${ride.id}/respond`, { token, body: { action: 'accept' } });
    const cancel = () => request(stack.baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH', token: customer, body: { status: 'CANCELLED' }
    });
    const first = accept(d1);
    let others;
    try {
      await Promise.race([calculating, first.then(() => assert.fail('Chưa tạm dừng được OSRM'))]);
      others = await Promise.all([
        accept(d2), cancel(),
        request(stack.baseUrl, '/api/drivers/d1/location', { method: 'PATCH', token: d1, body: hanoi.pickup }),
        request(stack.baseUrl, '/api/drivers/d1/availability', { method: 'PATCH', token: d1, body: { isOnline: false } })
      ]);
    } finally {
      resume();
    }
    const [assignedStatus, assigned] = await first;
    assert.equal(assignedStatus, 200);
    assert.equal(assigned.driverId, 'd1');
    assert.deepEqual(others.map(([code]) => code), [409, 409, 409, 409]);
    const [cancelStatus, cancelled] = await cancel();
    assert.equal(cancelStatus, 200);
    assert.equal(cancelled.payment.status, 'REFUNDED');
  });

  test('Một khách đặt đồng thời hai lần chỉ tạo một chuyến và một giao dịch', async t => {
    const stack = await startStack(
      { gateway: 3316, user: 3317, driver: 3318, payment: 3319, ride: 3320 },
      { ...localRideEnv, DISABLE_OSRM: '1' }
    );
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const [tooFar] = await request(stack.baseUrl, '/api/rides', {
      token, body: { ...booking, destination: { lat: 21.0285, lng: 105.8542 } }
    });
    assert.equal(tooFar, 400, 'Yêu cầu lỗi phải nhả khóa để khách thử lại');

    const book = () => request(stack.baseUrl, '/api/rides', { token, body: booking });
    const results = await Promise.all([book(), book()]);
    assert.deepEqual(results.map(([status]) => status).sort(), [200, 409]);

    const ride = results.find(([status]) => status === 200)[1];
    const rides = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'ride', 'ride.json'), 'utf8'));
    const payments = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'payment', 'payment.json'), 'utf8'));
    assert.deepEqual(rides.map(r => r.id), [ride.id]);
    assert.deepEqual(payments.map(p => p.rideId), [ride.id]);
    assert.equal(payments[0].status, 'AUTHORIZED');

    const [cancelled] = await request(stack.baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH', token, body: { status: 'CANCELLED' }
    });
    assert.equal(cancelled, 200);
    assert.equal((await book())[0], 200, 'Khách có thể đặt lại sau khi hủy');
  });

  test('Một tài xế nhận đồng thời hai chuyến chỉ được giao một chuyến', async t => {
    // Giữ yêu cầu tính đường đủ lâu để hai lần nhận chuyến chồng lên nhau.
    const osrmUrl = await delayedOsrm(() => wait(400));
    const stack = await startStack(
      { gateway: 3321, user: 3322, driver: 3323, payment: 3324, ride: 3325 },
      { ...localRideEnv, DISABLE_OSRM: '0', OSRM_URL: osrmUrl }
    );
    t.after(() => stack.stop());
    const customer = await loginToken(stack, '0398476100');
    const [, second] = await request(stack.baseUrl, '/api/auth/register', {
      body: { name: 'Khách thứ hai', phone: '0911111177', password: 'password123', role: 'customer' }
    });
    const driver = await loginToken(stack, '0398476103');
    const created = await Promise.all([customer, second.token].map(token =>
      request(stack.baseUrl, '/api/rides', { token, body: booking })
    ));
    assert.deepEqual(created.map(([status]) => status), [200, 200]);

    const accept = (token, id) => request(stack.baseUrl, `/api/rides/${id}/respond`, {
      token, body: { action: 'accept' }
    });
    const results = await Promise.all(created.map(([, ride]) => accept(driver, ride.id)));
    assert.deepEqual(results.map(([status]) => status).sort(), [200, 409]);
    const rides = JSON.parse(fs.readFileSync(path.join(stack.dataDir, 'ride', 'ride.json'), 'utf8'));
    assert.deepEqual(rides.map(r => r.status).sort(), ['ASSIGNED', 'SEARCHING']);
    assert.equal(rides.find(r => r.status === 'ASSIGNED').driverId, 'd1');
    const openRide = rides.find(r => r.status === 'SEARCHING');
    assert.equal(openRide.driverId, null);
    assert.equal((await accept(driver, openRide.id))[0], 409, 'Tài xế đang bận');
    const otherDriver = await loginToken(stack, '0398476104');
    assert.equal((await accept(otherDriver, openRide.id))[0], 200, 'Tài xế khác vẫn nhận được chuyến');
  });

  test('Tự gán không giao hai chuyến cho cùng tài xế kể cả khi SINGLE_ACTIVE_RIDE=0', async t => {
    const stack = await startStack(
      { gateway: 3326, user: 3327, driver: 3328, payment: 3329, ride: 3330 },
      {
        ...localRideEnv, DISABLE_OSRM: '1', SINGLE_ACTIVE_RIDE: '0',
        DEMO_AUTO_ACCEPT: '1', DEMO_AUTO_ACCEPT_DELAY_MS: '60'
      }
    );
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const book = () => request(stack.baseUrl, '/api/rides', { token, body: booking });
    const created = await Promise.all([book(), book()]);
    assert.deepEqual(created.map(([status]) => status), [200, 200]);
    await wait(120);
    const poll = async id => {
      const [status, ride] = await request(stack.baseUrl, `/api/rides/${id}`, { token });
      assert.equal(status, 200);
      return ride;
    };
    const rides = await Promise.all(created.map(([, ride]) => poll(ride.id)));
    assert.deepEqual(rides.map(r => r.status).sort(), ['ASSIGNED', 'SEARCHING']);
    const assigned = rides.find(r => r.status === 'ASSIGNED');
    const open = rides.find(r => r.status === 'SEARCHING');
    assert.equal((await poll(open.id)).status, 'SEARCHING', 'Tài xế còn bận');
    const [cancelled] = await request(stack.baseUrl, `/api/rides/${assigned.id}/status`, {
      method: 'PATCH', token, body: { status: 'CANCELLED' }
    });
    assert.equal(cancelled, 200);
    assert.equal((await poll(open.id)).driverId, assigned.driverId, 'Tài xế rảnh lại sau khi hủy');
  });

  test('Lazy offer timeout (OFFER_TIMEOUT_MS=150): hết hạn chuyển tài xế tiếp theo -> tự hủy và hoàn tiền', async () => {
    const stack = await startStack(
      { gateway: 3286, user: 3287, driver: 3288, payment: 3289, ride: 3290 },
      { DISABLE_OSRM: '1', OFFER_TIMEOUT_MS: '150' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });

      const [bookStatus, ride] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'demo'
        }
      });
      assert.equal(bookStatus, 200);
      assert.equal(ride.status, 'SEARCHING');
      assert.equal(ride.offeredDriver.id, 'd1');

      // Quá 150ms không có tài xế nào nhận -> tự hủy & hoàn tiền demo (REFUNDED)
      await wait(220);
      const [poll2Status, poll2Ride] = await request(stack.baseUrl, `/api/rides/${ride.id}`, {
        token: custAuth.token
      });
      assert.equal(poll2Status, 200);
      assert.equal(poll2Ride.status, 'CANCELLED');
      assert.equal(poll2Ride.cancelledBy, 'system');
      assert.equal(poll2Ride.payment.status, 'REFUNDED');
    } finally {
      await stack.stop();
    }
  });

  test('DEMO_AUTO_ACCEPT=1 tự động gán tài xế và ghi event AUTO_ACCEPTED_DEMO', async () => {
    const stack = await startStack(
      { gateway: 3291, user: 3292, driver: 3293, payment: 3294, ride: 3295 },
      { DISABLE_OSRM: '1', DEMO_AUTO_ACCEPT: '1', DEMO_AUTO_ACCEPT_DELAY_MS: '60' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });

      const [, ride] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'cash'
        }
      });
      assert.equal(ride.status, 'SEARCHING');

      await wait(120);
      const [pollStatus, updated] = await request(stack.baseUrl, `/api/rides/${ride.id}`, {
        token: custAuth.token
      });
      assert.equal(pollStatus, 200);
      assert.equal(updated.status, 'ASSIGNED');
      assert.equal(updated.driver.id, 'd1');
      assert.equal(updated.events, undefined, 'khách hàng không nhận Event Log nội bộ');

      const [, adminAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { username: 'admin', password: 'admin' }
      });
      const [, adminRides] = await request(stack.baseUrl, '/api/admin/rides', { token: adminAuth.token });
      const adminView = adminRides.find(r => r.id === ride.id);
      assert.ok(adminView.events.some(e => e.action === 'AUTO_ACCEPTED_DEMO'));
    } finally {
      await stack.stop();
    }
  });

  test('Payment idempotency (200/409) & Eventual Consistency khi Payment Service sập lúc COMPLETED rồi retry-payment', async () => {
    const ports = { gateway: 3296, user: 3297, driver: 3298, payment: 3299, ride: 3300 };
    const stack = await startStack(ports, { DISABLE_OSRM: '1' });

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476103', password: '123456' }
      });

      // 1. Direct Payment idempotency: CAPTURED x2 -> 200, sau đó REFUNDED -> 409
      const [pCreateStatus, pCreated] = await request(
        `http://127.0.0.1:${ports.payment}`,
        '/payments',
        {
          method: 'POST',
          headers: { 'x-internal-token': INTERNAL_TOKEN },
          body: { rideId: 'idem-ride-1', amount: 25000, method: 'demo' }
        }
      );
      assert.equal(pCreateStatus, 200);
      assert.equal(pCreated.status, 'AUTHORIZED');

      const [cap1Status, cap1] = await request(
        `http://127.0.0.1:${ports.payment}`,
        `/payments/${pCreated.id}`,
        {
          method: 'PATCH',
          headers: { 'x-internal-token': INTERNAL_TOKEN },
          body: { status: 'CAPTURED' }
        }
      );
      assert.equal(cap1Status, 200);
      assert.equal(cap1.status, 'CAPTURED');

      const [cap2Status, cap2] = await request(
        `http://127.0.0.1:${ports.payment}`,
        `/payments/${pCreated.id}`,
        {
          method: 'PATCH',
          headers: { 'x-internal-token': INTERNAL_TOKEN },
          body: { status: 'CAPTURED' }
        }
      );
      assert.equal(cap2Status, 200);
      assert.equal(cap2.status, 'CAPTURED');

      const [invalidRefundStatus] = await request(
        `http://127.0.0.1:${ports.payment}`,
        `/payments/${pCreated.id}`,
        {
          method: 'PATCH',
          headers: { 'x-internal-token': INTERNAL_TOKEN },
          body: { status: 'REFUNDED' }
        }
      );
      assert.equal(invalidRefundStatus, 409);

      // 2. Eventual Consistency: đặt chuyến -> d1 chạy tới IN_PROGRESS -> tắt riêng Payment Service
      const [, ride] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'demo'
        }
      });
      await request(stack.baseUrl, `/api/rides/${ride.id}/respond`, {
        method: 'POST',
        token: d1Auth.token,
        body: { action: 'accept' }
      });
      await request(stack.baseUrl, `/api/rides/${ride.id}/status`, {
        method: 'PATCH',
        token: d1Auth.token,
        body: { status: 'ARRIVED' }
      });
      await request(stack.baseUrl, `/api/rides/${ride.id}/status`, {
        method: 'PATCH',
        token: d1Auth.token,
        body: { status: 'IN_PROGRESS' }
      });

      // Giết riêng Payment Service trước khi tài xế bấm Hoàn thành
      await stopChild(stack.procs.payment);

      const [compDownStatus, compDownRide] = await request(
        stack.baseUrl,
        `/api/rides/${ride.id}/status`,
        {
          method: 'PATCH',
          token: d1Auth.token,
          body: { status: 'COMPLETED' }
        }
      );
      assert.equal(compDownStatus, 200);
      assert.equal(compDownRide.status, 'COMPLETED');
      assert.equal(compDownRide.payment.status, 'AUTHORIZED');
      assert.equal(compDownRide.paymentSyncPending, true);
      assert.equal(compDownRide.events, undefined, 'tài xế không nhận Event Log nội bộ');

      const [, adminAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { username: 'admin', password: 'admin' }
      });
      const [, adminRides] = await request(stack.baseUrl, '/api/admin/rides', { token: adminAuth.token });
      const adminView = adminRides.find(r => r.id === ride.id);
      assert.ok(adminView.events.some(e => e.action === 'PAYMENT_CAPTURED' && e.status >= 500));

      // Khi Payment chưa phục hồi, hai người bấm đồng bộ cùng lúc chỉ được gửi một yêu cầu.
      let attempts = 0;
      const unavailable = http.createServer(async (req, res) => {
        attempts++;
        await wait(250);
        res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'Đang khởi động Payment' }));
      });
      await new Promise(resolve => unavailable.listen(ports.payment, '127.0.0.1', resolve));
      const retry = token => request(stack.baseUrl, `/api/rides/${ride.id}/retry-payment`, { method: 'POST', token });
      try {
        const results = await Promise.all([retry(d1Auth.token), retry(adminAuth.token)]);
        assert.equal(attempts, 1);
        assert.deepEqual(results.map(([code]) => code).sort(), [409, 503]);
      } finally {
        await new Promise(resolve => unavailable.close(resolve));
      }

      // Khởi động lại Payment Service dùng cùng DATA_DIR & PORT rồi bấm retry-payment
      stack.procs.payment = await spawnService('payment', ports, stack.dataDir, { DISABLE_OSRM: '1' });

      const [retryStatus, retriedRide] = await retry(d1Auth.token);
      assert.equal(retryStatus, 200);
      assert.equal(retriedRide.payment.status, 'CAPTURED');
      assert.equal(retriedRide.paymentSyncPending, false);
      assert.equal(retriedRide.events, undefined, 'Tài xế không nhận nhật ký nội bộ');
      const [again, settled] = await retry(adminAuth.token);
      assert.equal(again, 200);
      assert.equal(settled.events.filter(e => e.action === 'PAYMENT_CAPTURED' && e.status === 200).length, 1);
    } finally {
      await stack.stop();
    }
  });

  test('Admin vẫn tìm và hoàn được tiền chuyến chưa có tài xế sau 50 chuyến mới hơn', async t => {
    const ports = { gateway: 3381, user: 3382, driver: 3383, payment: 3384, ride: 3385 };
    const env = { ...localRideEnv, DISABLE_OSRM: '1' };
    const stack = await startStack(ports, env);
    t.after(() => stack.stop());
    const token = await loginToken(stack, '0398476100');
    const [, admin] = await request(stack.baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    const book = async () => {
      const [status, ride] = await request(stack.baseUrl, '/api/rides', { token, body: booking });
      assert.equal(status, 200);
      return ride;
    };
    const cancel = async id => {
      const [status, ride] = await request(stack.baseUrl, '/api/rides/' + id + '/status', {
        token, method: 'PATCH', body: { status: 'CANCELLED' }
      });
      assert.equal(status, 200);
      return ride;
    };
    const first = await book();
    await stopChild(stack.procs.payment);
    const pending = await cancel(first.id);
    assert.equal(pending.driverId, null);
    assert.equal(pending.paymentSyncPending, true);
    stack.procs.payment = await spawnService('payment', ports, stack.dataDir, env);

    // Tạo lịch sử qua Gateway trong kho JSON tạm. Chuyến đầu không còn nằm trong 50 chuyến gần nhất.
    for (let i = 0; i < 50; i++) {
      const next = await book();
      assert.equal((await cancel(next.id)).payment.status, 'REFUNDED');
    }
    const getLogs = async () => {
      const [status, rides] = await request(stack.baseUrl, '/api/admin/rides', { token: admin.token });
      assert.equal(status, 200);
      return rides;
    };
    const logs = await getLogs();
    assert.deepEqual(logs.filter(r => r.paymentSyncPending).map(r => r.id), [first.id]);
    assert.equal(logs.length, 51);
    const [status, synced] = await request(stack.baseUrl, '/api/rides/' + first.id + '/retry-payment', {
      token: admin.token, method: 'POST'
    });
    assert.equal(status, 200);
    assert.equal(synced.payment.status, 'REFUNDED');
    assert.equal(synced.paymentSyncPending, false);
    const updatedLogs = await getLogs();
    assert.equal(updatedLogs.length, 50);
    assert.ok(!updatedLogs.some(r => r.id === first.id));
    const [, detail] = await request(stack.baseUrl, '/api/rides/' + first.id, { token });
    assert.equal(detail.payment.status, 'REFUNDED');
  });

  test('Giới hạn quãng đường 50 km & bán kính tài xế 5 km khi DEMO_SPAWN=0', async () => {
    const stack = await startStack(
      { gateway: 3301, user: 3302, driver: 3303, payment: 3304, ride: 3305 },
      { DISABLE_OSRM: '1', DEMO_SPAWN: '0', MAX_RIDE_DISTANCE_KM: '50', MAX_DRIVER_MATCH_RADIUS_KM: '5' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });

      // 1. Tuyến > 50 km (TP.HCM -> Hà Nội): báo giá serviceable=false, đặt xe trả 400
      const [farQuoteStatus, farQuote] = await request(stack.baseUrl, '/api/quote', {
        body: {
          pickup: { lat: 10.7769, lng: 106.7009 },
          destination: { lat: 21.0285, lng: 105.8542 }
        }
      });
      assert.equal(farQuoteStatus, 200);
      assert.equal(farQuote.serviceable, false);
      assert.match(farQuote.unserviceableReason, /50 km/);

      const [farBookStatus] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7769, lng: 106.7009 },
          destination: { lat: 21.0285, lng: 105.8542 },
          method: 'cash'
        }
      });
      assert.equal(farBookStatus, 400);

      // 2. Tuyến ngắn ở Hà Nội (< 50 km) nhưng ngoài bán kính 5 km so với tài xế mẫu tại TP.HCM
      const [outRadiusQuoteStatus, outRadiusQuote] = await request(stack.baseUrl, '/api/quote', {
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 }
        }
      });
      assert.equal(outRadiusQuoteStatus, 200);
      assert.equal(outRadiusQuote.serviceable, false);
      assert.match(outRadiusQuote.unserviceableReason, /không có tài xế gần khu vực bạn đặt/);

      const [outRadiusBookStatus] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 },
          method: 'demo'
        }
      });
      assert.equal(outRadiusBookStatus, 503);
    } finally {
      await stack.stop();
    }
  });

  test('DEMO_SPAWN=1 tự rải tài xế quanh điểm đón ngoài vùng & bắt buộc đăng nhập chống xem/hủy chéo', async () => {
    const stack = await startStack(
      { gateway: 3306, user: 3307, driver: 3308, payment: 3309, ride: 3310 },
      { DISABLE_OSRM: '1', DEMO_SPAWN: '1', OFFER_TIMEOUT_MS: '180' }
    );

    try {
      // 1. Báo giá ngoài TP.HCM (tại Hà Nội) xem được trước khi đăng nhập -> DEMO_SPAWN=1 cho phép đặt
      const [spawnQuoteStatus, spawnQuote] = await request(stack.baseUrl, '/api/quote', {
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 }
        }
      });
      assert.equal(spawnQuoteStatus, 200);
      assert.equal(spawnQuote.serviceable, true);
      assert.equal(spawnQuote.demoSpawnWillTrigger, true);

      // Chưa đăng nhập gọi POST /api/rides phải bị chặn 401
      const [unauthBook] = await request(stack.baseUrl, '/api/rides', {
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 },
          method: 'demo'
        }
      });
      assert.equal(unauthBook, 401);

      // 2. Khách hàng 1 đăng nhập đặt chuyến tại Hà Nội -> rải tài xế 1-2 km
      const [, cust1] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });
      const [, cust2] = await request(stack.baseUrl, '/api/auth/register', {
        body: { name: 'Khách Hà Nội 2', phone: '0911111188', password: 'password123', role: 'customer' }
      });

      const [bookStatus, ride1] = await request(stack.baseUrl, '/api/rides', {
        token: cust1.token,
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 },
          method: 'demo'
        }
      });
      assert.equal(bookStatus, 200);
      assert.equal(ride1.status, 'SEARCHING');
      assert.equal(ride1.events, undefined);
      assert.ok(Math.abs(ride1.offeredDriver.lat - 21.0285) < 0.02);

      const [, adminAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { username: 'admin', password: 'admin' }
      });
      const [, adminRides] = await request(stack.baseUrl, '/api/admin/rides', { token: adminAuth.token });
      const adminRide1 = adminRides.find(r => r.id === ride1.id);
      assert.ok(adminRide1.events.some(e => e.action === 'DEMO_SPAWN_DRIVERS'));

      // 3. Chống xem/hủy trộm chuyến nếu thiếu token (401) hoặc là khách khác (403)
      const [noTokenGet] = await request(stack.baseUrl, `/api/rides/${ride1.id}`);
      assert.equal(noTokenGet, 401);

      const [otherCustGet] = await request(stack.baseUrl, `/api/rides/${ride1.id}`, {
        token: cust2.token
      });
      assert.equal(otherCustGet, 403);

      const [validGetStatus, validGet] = await request(stack.baseUrl, `/api/rides/${ride1.id}`, {
        token: cust1.token
      });
      assert.equal(validGetStatus, 200);
      assert.equal(validGet.id, ride1.id);

      const [otherCustCancel] = await request(stack.baseUrl, `/api/rides/${ride1.id}/status`, {
        method: 'PATCH',
        token: cust2.token,
        body: { status: 'CANCELLED' }
      });
      assert.equal(otherCustCancel, 403);

      const [validCancelStatus, validCancelled] = await request(
        stack.baseUrl,
        `/api/rides/${ride1.id}/status`,
        {
          method: 'PATCH',
          token: cust1.token,
          body: { status: 'CANCELLED' }
        }
      );
      assert.equal(validCancelStatus, 200);
      assert.equal(validCancelled.status, 'CANCELLED');
      assert.equal(validCancelled.payment.status, 'REFUNDED');

      // 4. Đặt thêm 1 chuyến nữa ở Hà Nội, chờ timeout -> vẫn giữ đúng luồng hết giờ tự hủy + REFUNDED
      const [r2Status, r2] = await request(stack.baseUrl, '/api/rides', {
        token: cust1.token,
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 },
          method: 'demo'
        }
      });
      assert.equal(r2Status, 200);
      await wait(240);
      const [, r2Final] = await request(stack.baseUrl, `/api/rides/${r2.id}`, {
        token: cust1.token
      });
      assert.equal(r2Final.status, 'CANCELLED');
      assert.equal(r2Final.cancelledBy, 'system');
      assert.equal(r2Final.payment.status, 'REFUNDED');
    } finally {
      await stack.stop();
    }
  });

  test('Delay đổi vị trí tài xế: chặn 429 trong thời gian chờ rồi cho nhận 200', async () => {
    const stack = await startStack(
      { gateway: 3311, user: 3312, driver: 3313, payment: 3314, ride: 3315 },
      { DISABLE_OSRM: '1', DRIVER_LOCATION_COOLDOWN_MS: '2000' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476100', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0398476103', password: '123456' }
      });

      const [locStatus, locBody] = await request(stack.baseUrl, '/api/drivers/d1/location', {
        method: 'PATCH',
        token: d1Auth.token,
        body: { lat: 10.779, lng: 106.696 }
      });
      assert.equal(locStatus, 200);
      assert.ok(locBody.locationCooldownUntil);

      const [, ride] = await request(stack.baseUrl, '/api/rides', {
        token: custAuth.token,
        body: {
          userId: custAuth.user.id,
          pickup: { lat: 10.7805, lng: 106.6951 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'cash'
        }
      });

      // Chưa hết delay sau đổi vị trí -> chặn 429
      const [earlyStatus, earlyBody] = await request(
        stack.baseUrl,
        `/api/rides/${ride.id}/respond`,
        {
          method: 'POST',
          token: d1Auth.token,
          body: { action: 'accept' }
        }
      );
      assert.equal(earlyStatus, 429);
      assert.match(earlyBody.error, /Vừa đổi vị trí/);

      // Tính theo mốc máy chủ trả về, kể cả khi tạo chuyến mất nhiều thời gian.
      await wait(Math.max(0, Date.parse(locBody.locationCooldownUntil) - Date.now()) + 50);
      const [okStatus, okBody] = await request(
        stack.baseUrl,
        `/api/rides/${ride.id}/respond`,
        {
          method: 'POST',
          token: d1Auth.token,
          body: { action: 'accept' }
        }
      );
      assert.equal(okStatus, 200);
      assert.equal(okBody.status, 'ASSIGNED');
      assert.equal(okBody.driver.id, 'd1');
    } finally {
      await stack.stop();
    }
  });
});
