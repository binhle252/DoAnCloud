const { suite, test, after } = require('node:test');
const assert = require('node:assert/strict');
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

async function startStack(ports, extraEnv = {}) {
  const dataDir = createTempDir();
  const procs = {};
  for (const name of ['user', 'driver', 'payment', 'ride']) {
    procs[name] = await spawnService(name, ports, dataDir, extraEnv);
  }
  procs.gateway = await spawnService('gateway', ports, dataDir, extraEnv);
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
        body: { phone: '0911111111', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0922222222', password: '123456' }
      });
      const [, d2Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0922222223', password: '123456' }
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

      // Broadcast: cả d1 và d2 trong bán kính 15 km đều nhìn thấy cuốc SEARCHING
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

  test('Lazy offer timeout (OFFER_TIMEOUT_MS=150): hết hạn chuyển tài xế tiếp theo -> tự hủy và hoàn tiền', async () => {
    const stack = await startStack(
      { gateway: 3286, user: 3287, driver: 3288, payment: 3289, ride: 3290 },
      { DISABLE_OSRM: '1', OFFER_TIMEOUT_MS: '150' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0911111111', password: '123456' }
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
        body: { phone: '0911111111', password: '123456' }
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
        body: { phone: '0911111111', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0922222222', password: '123456' }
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

      // Khởi động lại Payment Service dùng cùng DATA_DIR & PORT rồi bấm retry-payment
      stack.procs.payment = await spawnService('payment', ports, stack.dataDir, { DISABLE_OSRM: '1' });

      const [retryStatus, retriedRide] = await request(
        stack.baseUrl,
        `/api/rides/${ride.id}/retry-payment`,
        {
          method: 'POST',
          token: d1Auth.token
        }
      );
      assert.equal(retryStatus, 200);
      assert.equal(retriedRide.payment.status, 'CAPTURED');
      assert.equal(retriedRide.paymentSyncPending, false);
    } finally {
      await stack.stop();
    }
  });

  test('Giới hạn quãng đường 50 km & bán kính tài xế 15 km khi DEMO_SPAWN=0', async () => {
    const stack = await startStack(
      { gateway: 3301, user: 3302, driver: 3303, payment: 3304, ride: 3305 },
      { DISABLE_OSRM: '1', DEMO_SPAWN: '0', MAX_RIDE_DISTANCE_KM: '50', MAX_DRIVER_MATCH_RADIUS_KM: '15' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0911111111', password: '123456' }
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

      // 2. Tuyến ngắn ở Hà Nội (< 50 km) nhưng ngoài bán kính 15 km so với tài xế mẫu tại TP.HCM
      const [outRadiusQuoteStatus, outRadiusQuote] = await request(stack.baseUrl, '/api/quote', {
        body: {
          pickup: { lat: 21.0285, lng: 105.8542 },
          destination: { lat: 21.0355, lng: 105.8602 }
        }
      });
      assert.equal(outRadiusQuoteStatus, 200);
      assert.equal(outRadiusQuote.serviceable, false);
      assert.match(outRadiusQuote.unserviceableReason, /Chưa có tài xế quanh khu vực này/);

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
        body: { phone: '0911111111', password: '123456' }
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

  test('Delay đổi vị trí tài xế (DRIVER_LOCATION_COOLDOWN_MS=400): chặn 429 trong thời gian chờ rồi cho nhận 200', async () => {
    const stack = await startStack(
      { gateway: 3311, user: 3312, driver: 3313, payment: 3314, ride: 3315 },
      { DISABLE_OSRM: '1', DRIVER_LOCATION_COOLDOWN_MS: '400' }
    );

    try {
      const [, custAuth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0911111111', password: '123456' }
      });
      const [, d1Auth] = await request(stack.baseUrl, '/api/auth/login', {
        body: { phone: '0922222222', password: '123456' }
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

      // Chờ hết 400ms cooldown -> nhận cuốc thành công 200
      await wait(450);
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
