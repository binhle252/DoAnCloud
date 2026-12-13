const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { connectDrivers, prepareCityDrivers } = require('../test-utils/driver-tabs');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function request(baseUrl, pathname, body, method, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
  const text = await res.text();
  return [res.status, text ? JSON.parse(text) : {}];
}

async function loginAs(baseUrl, phone, password) {
  const [status, data] = await request(baseUrl, '/api/auth/login', { phone, password });
  assert.equal(status, 200, `Đăng nhập ${phone} phải thành công`);
  return { ...data, headers: { authorization: `Bearer ${data.token}` } };
}

async function stopProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // fallback below
    }
  }
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function waitForReady(baseUrl, expectedStatus = 200) {
  for (let i = 0; i < 60; i++) {
    try {
      const [status] = await request(baseUrl, '/health');
      if (status === expectedStatus) return true;
    } catch {
      // wait for startup
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

async function waitForApiHealth(baseUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const [status] = await request(baseUrl, '/api/health');
      if (status === 200) return true;
    } catch {
      // wait for all services
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

function spawnStack(dir, basePort) {
  prepareCityDrivers(dir);
  return spawn(process.execPath, ['start.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DISABLE_OSRM: '1',
      DATA_DIR: dir,
      PORT: String(basePort),
      USER_PORT: String(basePort + 1),
      DRIVER_PORT: String(basePort + 2),
      PAYMENT_PORT: String(basePort + 3),
      RIDE_PORT: String(basePort + 4)
    },
    stdio: 'ignore'
  });
}

describe('CloudRide backend & integration tests', () => {
  const baseUrl = 'http://localhost:3190';
  let dir;
  let child;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-main-'));
    child = spawnStack(dir, 3190);
    const ready = await waitForApiHealth(baseUrl);
    assert.ok(ready, 'Gateway và 4 service phải sẵn sàng');
    await connectDrivers(baseUrl);
  });

  after(async () => {
    await stopProcessTree(child);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('phục vụ giao diện tĩnh /, /app.js, /style.css và /favicon.ico', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /CloudRide/);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /text\/javascript/);
    await jsRes.text();

    const cssRes = await fetch(`${baseUrl}/style.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    await cssRes.text();

    const favRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 204);
  });

  test('health check gateway + 4 service (ẩn chi tiết khi thiếu token, đầy đủ với Admin) và ẩn Payment Service khỏi gateway', async () => {
    const [gwStatus, gwBody] = await request(baseUrl, '/health');
    assert.equal(gwStatus, 200);
    assert.deepEqual(gwBody, { service: 'gateway', status: 'ok' });

    // Không có token -> /api/health chỉ trả trạng thái tổng quát, ẩn topology nội bộ
    const [pubApiStatus, pubApiBody] = await request(baseUrl, '/api/health');
    assert.equal(pubApiStatus, 200);
    assert.equal(pubApiBody.status, 'ok');
    assert.equal(pubApiBody.gateway, 'ok');
    assert.ok(pubApiBody.checkedAt);
    assert.equal(pubApiBody.services, undefined);
    assert.equal(pubApiBody.storage, undefined);

    // Có Admin token -> /api/health trả đầy đủ services, storage, latencies
    const adm = await loginAs(baseUrl, 'admin', 'admin');
    const [apiStatus, apiBody] = await request(baseUrl, '/api/health', undefined, 'GET', adm.headers);
    assert.equal(apiStatus, 200);
    assert.equal(apiBody.status, 'ok');
    assert.deepEqual(apiBody.services, {
      user: 'ok',
      driver: 'ok',
      payment: 'ok',
      ride: 'ok'
    });
    assert.deepEqual(apiBody.storage, {
      user: 'json',
      driver: 'json',
      payment: 'json',
      ride: 'json'
    });

    const [paymentStatus] = await request(baseUrl, '/api/payments', {
      rideId: 'r1',
      amount: 16000,
      method: 'demo'
    });
    assert.equal(paymentStatus, 404);
  });

  test('tính giá tối thiểu 0.5 km (16.000đ), giới hạn 1 chuyến đang mở (409) và gán đúng tài xế gần nhất', async () => {
    const [shortStatus, shortQuote] = await request(baseUrl, '/api/quote', {
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.7774, lng: 106.7012 }
    });
    assert.equal(shortStatus, 200);
    assert.equal(shortQuote.distanceKm, 0.5);
    assert.equal(shortQuote.fare, 16000);

    const cust = await loginAs(baseUrl, '0398476100', '123456');

    const [s1, rideNearD1] = await request(
      baseUrl,
      '/api/rides',
      {
        pickup: { lat: 10.7806, lng: 106.6952 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      },
      'POST',
      cust.headers
    );
    assert.equal(s1, 200);
    assert.equal(rideNearD1.status, 'SEARCHING');
    assert.equal(rideNearD1.offeredDriver.id, 'd1');
    assert.equal(rideNearD1.userId, cust.user.id);
    assert.equal(rideNearD1.passengerName, cust.user.name);

    // Đang có chuyến SEARCHING chưa xong -> đặt thêm chuyến mới bị chặn 409 (SINGLE_ACTIVE_RIDE mặc định)
    const [dupRideStatus] = await request(
      baseUrl,
      '/api/rides',
      {
        pickup: { lat: 10.7681, lng: 106.6881 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      },
      'POST',
      cust.headers
    );
    assert.equal(dupRideStatus, 409);

    // Hủy chuyến đầu xong mới đặt chuyến thứ 2 gần d2
    const [cancel1] = await request(
      baseUrl,
      `/api/rides/${rideNearD1.id}/status`,
      { status: 'CANCELLED' },
      'PATCH',
      cust.headers
    );
    assert.equal(cancel1, 200);

    const [s2, rideNearD2] = await request(
      baseUrl,
      '/api/rides',
      {
        pickup: { lat: 10.7681, lng: 106.6881 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      },
      'POST',
      cust.headers
    );
    assert.equal(s2, 200);
    assert.equal(rideNearD2.status, 'SEARCHING');
    assert.equal(rideNearD2.offeredDriver.id, 'd2');

    await request(baseUrl, `/api/rides/${rideNearD2.id}/status`, { status: 'CANCELLED' }, 'PATCH', cust.headers);
  });

  test('bắt buộc đăng nhập để đặt xe (401/403), thanh toán giả lập (demo) và chặn xem/hủy chéo', async () => {
    const pickup = { lat: 10.7769, lng: 106.7009 };
    const destination = { lat: 10.79, lng: 106.71 };

    // Không có token -> 401; tài xế hoặc admin đặt xe -> 403
    const [unauthBook] = await request(baseUrl, '/api/rides', { pickup, destination, method: 'demo' });
    assert.equal(unauthBook, 401);

    const drv = await loginAs(baseUrl, '0398476103', '123456');
    const [drvBook] = await request(baseUrl, '/api/rides', { pickup, destination, method: 'demo' }, 'POST', drv.headers);
    assert.equal(drvBook, 403);

    const adm = await loginAs(baseUrl, 'admin', 'admin');
    const [admBook] = await request(baseUrl, '/api/rides', { pickup, destination, method: 'demo' }, 'POST', adm.headers);
    assert.equal(admBook, 403);

    const [regOtherStatus, otherCust] = await request(baseUrl, '/api/auth/register', {
      name: 'Khách Hai',
      phone: '0911111112',
      password: 'password123',
      role: 'customer'
    });
    assert.equal(regOtherStatus, 201);
    const otherHeaders = { authorization: `Bearer ${otherCust.token}` };

    const cust = await loginAs(baseUrl, '0398476100', '123456');

    const [spoofBook] = await request(
      baseUrl,
      '/api/rides',
      { userId: otherCust.user.id, pickup, destination, method: 'demo' },
      'POST',
      cust.headers
    );
    assert.equal(spoofBook, 403);

    const [quoteStatus, quote] = await request(baseUrl, '/api/quote', { pickup, destination });
    assert.equal(quoteStatus, 200);
    assert.ok(quote.fare >= 16000);

    const [rideStatus, ride] = await request(
      baseUrl,
      '/api/rides',
      { pickup, destination, method: 'demo' },
      'POST',
      cust.headers
    );
    assert.equal(rideStatus, 200);
    assert.equal(ride.guestToken, undefined);
    assert.equal(ride.userId, cust.user.id);
    assert.equal(ride.passengerName, cust.user.name);
    assert.equal(ride.fare, quote.fare);
    assert.equal(ride.distanceKm, quote.distanceKm);
    assert.equal(ride.status, 'SEARCHING');
    assert.equal(ride.payment.method, 'demo');
    assert.equal(ride.payment.status, 'AUTHORIZED');
    assert.equal(ride.payment.amount, quote.fare);

    // Chặn không token (401) và khách khác xem/hủy chuyến (403)
    const [unauthDetailStatus] = await request(baseUrl, `/api/rides/${ride.id}`);
    assert.equal(unauthDetailStatus, 401);

    const [otherDetailStatus] = await request(baseUrl, `/api/rides/${ride.id}`, undefined, 'GET', otherHeaders);
    assert.equal(otherDetailStatus, 403);

    const [otherCancelStatus] = await request(
      baseUrl,
      `/api/rides/${ride.id}/status`,
      { status: 'CANCELLED' },
      'PATCH',
      otherHeaders
    );
    assert.equal(otherCancelStatus, 403);

    const [savedStatus, saved] = await request(baseUrl, `/api/rides/${ride.id}`, undefined, 'GET', cust.headers);
    assert.equal(savedStatus, 200);
    assert.equal(saved.id, ride.id);
    assert.equal(saved.payment.status, 'AUTHORIZED');

    const [admDetailStatus] = await request(baseUrl, `/api/rides/${ride.id}`, undefined, 'GET', adm.headers);
    assert.equal(admDetailStatus, 200);

    const [unauthListStatus] = await request(baseUrl, `/api/rides?userId=${encodeURIComponent(cust.user.id)}`);
    assert.equal(unauthListStatus, 401);

    const [noUserListStatus, noUserListBody] = await request(baseUrl, '/api/rides', undefined, 'GET', cust.headers);
    assert.equal(noUserListStatus, 400);
    assert.equal(noUserListBody.error, 'Vui lòng cung cấp userId để tra cứu danh sách chuyến đi');

    const [listStatus, userRides] = await request(
      baseUrl,
      `/api/rides?userId=${encodeURIComponent(cust.user.id)}`,
      undefined,
      'GET',
      cust.headers
    );
    assert.equal(listStatus, 200);
    assert.ok(userRides.some(r => r.id === ride.id));

    const utf8Name = 'Nguyễn Thị Ơn — Quận 1';
    const [utf8Status, utf8User] = await request(baseUrl, '/api/auth/register', {
      name: utf8Name,
      phone: '0911111113',
      password: 'password123',
      role: 'customer'
    });
    assert.equal(utf8Status, 201);
    assert.equal(utf8User.user.name, utf8Name);

    // Dọn chuyến demo để các ca test sau của user1 không bị vướng SINGLE_ACTIVE_RIDE
    await request(baseUrl, `/api/rides/${ride.id}/status`, { status: 'CANCELLED' }, 'PATCH', cust.headers);
  });

  test('đặt xe thanh toán tiền mặt (cash): khớp giá báo và trạng thái PENDING', async () => {
    const pickup = { lat: 10.772, lng: 106.698 };
    const destination = { lat: 10.785, lng: 106.705 };

    const cust = await loginAs(baseUrl, '0398476100', '123456');
    const [, quote] = await request(baseUrl, '/api/quote', { pickup, destination });

    const [rideStatus, ride] = await request(
      baseUrl,
      '/api/rides',
      { pickup, destination, method: 'cash' },
      'POST',
      cust.headers
    );

    assert.equal(rideStatus, 200);
    assert.equal(ride.fare, quote.fare);
    assert.equal(ride.status, 'SEARCHING');
    assert.equal(ride.payment.method, 'cash');
    assert.equal(ride.payment.status, 'PENDING');

    const [savedStatus, saved] = await request(baseUrl, `/api/rides/${ride.id}`, undefined, 'GET', cust.headers);
    assert.equal(savedStatus, 200);
    assert.equal(saved.payment.status, 'PENDING');

    await request(baseUrl, `/api/rides/${ride.id}/status`, { status: 'CANCELLED' }, 'PATCH', cust.headers);
  });

  test('trả 404 rõ ràng khi người dùng, tài xế hoặc chuyến đi không tồn tại', async () => {
    const cust = await loginAs(baseUrl, '0398476100', '123456');

    const admin = await loginAs(baseUrl, 'admin', 'admin');
    const [userStatus, userBody] = await request(baseUrl, '/api/users/khong-ton-tai', undefined, 'GET', admin.headers);
    assert.equal(userStatus, 404);
    assert.equal(userBody.error, 'Không tìm thấy người dùng');

    const [driverStatus, driverBody] = await request(baseUrl, '/api/drivers/khong-ton-tai');
    assert.equal(driverStatus, 404);
    assert.equal(driverBody.error, 'Không tìm thấy tài xế');

    const [unauthRideStatus] = await request(baseUrl, '/api/rides/khong-ton-tai');
    assert.equal(unauthRideStatus, 401);

    const [rideStatus, rideBody] = await request(
      baseUrl,
      '/api/rides/khong-ton-tai',
      undefined,
      'GET',
      cust.headers
    );
    assert.equal(rideStatus, 404);
    assert.equal(rideBody.error, 'Không tìm thấy chuyến đi');
  });

  test('trả lỗi 400/403/413 rõ ràng khi dữ liệu đầu vào sai và chặn POST /api/users khách vãng lai', async () => {
    const [guestDisabledStatus] = await request(baseUrl, '/api/users', { name: 'Guest' });
    assert.equal(guestDisabledStatus, 403);

    const [emptyNameStatus, emptyNameBody] = await request(baseUrl, '/api/auth/register', {
      name: '   ',
      phone: '0911111191',
      password: 'password123',
      role: 'customer'
    });
    assert.equal(emptyNameStatus, 400);
    assert.equal(emptyNameBody.error, 'Vui lòng nhập tên từ 1 đến 80 ký tự');

    const [longNameStatus, longNameBody] = await request(baseUrl, '/api/auth/register', {
      name: 'a'.repeat(81),
      phone: '0911111192',
      password: 'password123',
      role: 'customer'
    });
    assert.equal(longNameStatus, 400);
    assert.equal(longNameBody.error, 'Vui lòng nhập tên từ 1 đến 80 ký tự');

    const [badCoordStatus, badCoordBody] = await request(baseUrl, '/api/quote', {
      pickup: { lat: 999, lng: 0 },
      destination: { lat: 10.79, lng: 106.71 }
    });
    assert.equal(badCoordStatus, 400);
    assert.equal(badCoordBody.error, 'Tọa độ không hợp lệ');

    const [samePointStatus, samePointBody] = await request(baseUrl, '/api/quote', {
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.7769, lng: 106.7009 }
    });
    assert.equal(samePointStatus, 400);
    assert.equal(samePointBody.error, 'Điểm đón và điểm đến không được trùng nhau');

    const cust = await loginAs(baseUrl, '0398476100', '123456');

    const [badMethodStatus, badMethodBody] = await request(
      baseUrl,
      '/api/rides',
      {
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'card'
      },
      'POST',
      cust.headers
    );
    assert.equal(badMethodStatus, 400);
    assert.equal(badMethodBody.error, 'Thông tin chuyến đi không hợp lệ');

    const [badUserIdStatus, badUserIdBody] = await request(
      baseUrl,
      '/api/rides',
      {
        userId: 12345,
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      },
      'POST',
      cust.headers
    );
    assert.equal(badUserIdStatus, 400);
    assert.equal(badUserIdBody.error, 'Thông tin chuyến đi không hợp lệ');

    const [badJsonStatus, badJsonBody] = await request(baseUrl, '/api/auth/login', '{bad-json', 'POST');
    assert.equal(badJsonStatus, 400);
    assert.equal(badJsonBody.error, 'Dữ liệu JSON không hợp lệ');

    const [largeStatus, largeBody] = await request(
      baseUrl,
      '/api/auth/register',
      JSON.stringify({ name: 'x'.repeat(11000) }),
      'POST'
    );
    assert.equal(largeStatus, 413);
    assert.equal(largeBody.error, 'Dữ liệu quá lớn');
  });
});

describe('CloudRide persistence & fault isolation', () => {
  test('ID tăng theo từng bảng, không dùng lại số đã cấp trước khi dịch vụ dừng', async t => {
    const { createStore } = require('../storage');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-counters-'));
    const original = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    t.after(() => {
      if (original === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = original;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    for (const [service, prefix] of Object.entries({ user: 'user', driver: 'd', ride: 'ride', payment: 'payment' })) {
      const initial = [{ id: prefix + '10' }, { id: prefix + '2' }];
      const store = createStore(service, initial);
      await store.init();
      const rows = await Promise.all([1, 2].map(i => store.insert({ rideId: 'ride' + i })));
      assert.deepEqual(rows.map(x => x.id), [prefix + '11', prefix + '12']);
      assert.equal(await store.nextId(), prefix + '13');
      await store.close();

      const restarted = createStore(service);
      await restarted.init();
      assert.equal(await restarted.nextId(), prefix + '14');
      assert.deepEqual(await restarted.findById(prefix + '12'), rows[1]);
      await assert.rejects(restarted.insert({ id: prefix + '12', rideId: 'ride3' }), /Trùng ID/);
      await restarted.close();
    }
  });

  test('dữ liệu user và ride được lưu bền vững sau khi khởi động lại hệ thống', async () => {
    const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-persist-'));
    const persistUrl = 'http://localhost:3195';
    const secondUrl = 'http://localhost:3230';
    let first = spawnStack(persistDir, 3195);
    let second;

    try {
      assert.ok(await waitForApiHealth(persistUrl));
      await connectDrivers(persistUrl);
      const [regStatus, reg] = await request(persistUrl, '/api/auth/register', {
        name: 'Lan',
        phone: '0933111222',
        password: 'password123',
        role: 'customer'
      });
      assert.equal(regStatus, 201);
      assert.equal(reg.user.id, 'user15');
      const authHeaders = { authorization: `Bearer ${reg.token}` };

      const [rideStatus, ride] = await request(
        persistUrl,
        '/api/rides',
        {
          pickup: { lat: 10.7769, lng: 106.7009 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'demo'
        },
        'POST',
        authHeaders
      );
      assert.equal(rideStatus, 200);
      assert.equal(ride.id, 'ride1');
      assert.equal(ride.shortCode, 'CR-1');
      assert.equal(ride.payment.id, 'payment1');
      assert.equal(ride.payment.rideId, ride.id);
      assert.equal(ride.userId, reg.user.id);

      await stopProcessTree(first);
      first = null;

      second = spawnStack(persistDir, 3230);
      assert.ok(await waitForApiHealth(secondUrl));
      // Dữ liệu chuyến còn trên đĩa, kết nối các tab phải được thiết lập lại.
      await connectDrivers(secondUrl);

      const relogged = await loginAs(secondUrl, '0933111222', 'password123');
      const [userAfterStatus, userAfter] = await request(
        secondUrl, '/api/users/' + reg.user.id, undefined, 'GET', relogged.headers
      );
      assert.equal(userAfterStatus, 200);
      assert.equal(userAfter.name, 'Lan');

      const signups = await Promise.all([0, 1, 2].map(i => request(secondUrl, '/api/auth/register', {
        phone: '093311123' + i, name: 'Khách ' + i, password: 'password123', role: 'customer'
      })));
      assert.ok(signups.every(([status]) => status === 201));
      assert.deepEqual(signups.map(([, data]) => data.user.id).sort(), ['user16', 'user17', 'user18']);
      const [rideAfterStatus, rideAfter] = await request(
        secondUrl,
        `/api/rides/${ride.id}`,
        undefined,
        'GET',
        relogged.headers
      );
      assert.equal(rideAfterStatus, 200);
      assert.equal(rideAfter.id, ride.id);
      assert.equal(rideAfter.passengerName, 'Lan');
      assert.equal(rideAfter.payment.status, 'AUTHORIZED');
      assert.equal(rideAfter.offeredDriver.id, ride.offeredDriver.id);
    } finally {
      await stopProcessTree(first);
      await stopProcessTree(second);
      fs.rmSync(persistDir, { recursive: true, force: true });
    }
  });

  test('báo lỗi 503 rõ ràng và không lưu chuyến mồ côi khi Payment Service gặp sự cố', async () => {
    const faultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-fault-'));
    prepareCityDrivers(faultDir);
    const faultUrl = 'http://localhost:3210';
    const env = {
      ...process.env,
      DATA_DIR: faultDir,
      INTERNAL_TOKEN: 'fault-test-internal-token',
      AUTH_SECRET: 'fault-test-auth-secret',
      USER_URL: 'http://localhost:3211',
      DRIVER_URL: 'http://localhost:3212',
      PAYMENT_URL: 'http://localhost:3219',
      RIDE_URL: 'http://localhost:3214'
    };

    const procs = [
      spawn(process.execPath, ['service.js', 'user'], { cwd: ROOT, env: { ...env, PORT: '3211' }, stdio: 'ignore' }),
      spawn(process.execPath, ['service.js', 'driver'], { cwd: ROOT, env: { ...env, PORT: '3212' }, stdio: 'ignore' }),
      spawn(process.execPath, ['service.js', 'ride'], { cwd: ROOT, env: { ...env, PORT: '3214' }, stdio: 'ignore' }),
      spawn(process.execPath, ['gateway.js'], { cwd: ROOT, env: { ...env, PORT: '3210' }, stdio: 'ignore' })
    ];

    try {
      assert.ok(await waitForReady(faultUrl, 200));
      // Wait for user, driver, ride services to respond
      await waitForReady('http://localhost:3211', 200);
      await waitForReady('http://localhost:3212', 200);
      await waitForReady('http://localhost:3214', 200);

      const [pubHealthStatus, pubHealth] = await request(faultUrl, '/api/health');
      assert.equal(pubHealthStatus, 503);
      assert.equal(pubHealth.status, 'degraded');
      assert.equal(pubHealth.services, undefined);

      const adm = await loginAs(faultUrl, 'admin', 'admin');
      await connectDrivers(faultUrl);
      const [healthStatus, health] = await request(faultUrl, '/api/health', undefined, 'GET', adm.headers);
      assert.equal(healthStatus, 503);
      assert.equal(health.status, 'degraded');
      assert.equal(health.services.payment, 'unreachable');

      const cust = await loginAs(faultUrl, '0398476100', '123456');
      const [bookStatus, bookBody] = await request(
        faultUrl,
        '/api/rides',
        {
          pickup: { lat: 10.7769, lng: 106.7009 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'demo'
        },
        'POST',
        cust.headers
      );

      assert.equal(bookStatus, 503);
      assert.equal(bookBody.error, 'Không kết nối được payment service');

      const [listStatus, rides] = await request(
        faultUrl,
        `/api/rides?userId=${encodeURIComponent(cust.user.id)}`,
        undefined,
        'GET',
        cust.headers
      );
      assert.equal(listStatus, 200);
      assert.equal(rides.length, 0);
    } finally {
      for (const p of procs) await stopProcessTree(p);
      fs.rmSync(faultDir, { recursive: true, force: true });
    }
  });
});

describe('CloudRide Heroku boot & internal token security', () => {
  test('boot.js khởi động đúng service theo biến SERVICE và từ chối SERVICE sai', async () => {
    const bootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-boot-'));
    const userProc = spawn(process.execPath, ['boot.js'], {
      cwd: ROOT,
      env: { ...process.env, DATA_DIR: bootDir, SERVICE: 'user', PORT: '3225' },
      stdio: 'ignore'
    });

    try {
      assert.ok(await waitForReady('http://localhost:3225', 200));
      const [status, body] = await request('http://localhost:3225', '/health');
      assert.equal(status, 200);
      assert.deepEqual(body, { service: 'user', status: 'ok', storage: 'json' });
    } finally {
      await stopProcessTree(userProc);
      fs.rmSync(bootDir, { recursive: true, force: true });
    }

    const badExitCode = await new Promise(resolve => {
      const badProc = spawn(process.execPath, ['boot.js'], {
        cwd: ROOT,
        env: { ...process.env, SERVICE: 'invalid' },
        stdio: 'ignore'
      });
      badProc.on('exit', code => resolve(code));
    });
    assert.notEqual(badExitCode, 0);
  });

  test('INTERNAL_TOKEN chặn gọi thẳng cả 4 service nội bộ (403) nhưng cho phép qua Gateway (200)', async () => {
    const secDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-token-'));
    prepareCityDrivers(secDir);
    const gwUrl = 'http://localhost:3220';
    const userDirectUrl = 'http://localhost:3221';
    const driverDirectUrl = 'http://localhost:3222';
    const paymentDirectUrl = 'http://localhost:3223';
    const rideDirectUrl = 'http://localhost:3224';
    const env = {
      ...process.env,
      DISABLE_OSRM: '1',
      DATA_DIR: secDir,
      INTERNAL_TOKEN: 'secret-token',
      USER_PORT: '3221',
      DRIVER_PORT: '3222',
      PAYMENT_PORT: '3223',
      RIDE_PORT: '3224',
      PORT: '3220'
    };

    const proc = spawn(process.execPath, ['start.js'], {
      cwd: ROOT,
      env,
      stdio: 'ignore'
    });

    try {
      assert.ok(await waitForApiHealth(gwUrl));
      await connectDrivers(gwUrl);

      const [uStatus, uBody] = await request(userDirectUrl, '/users', { name: 'Direct' });
      assert.equal(uStatus, 403);
      assert.equal(uBody.error, 'Truy cập bị từ chối (dịch vụ nội bộ)');

      const [dStatus, dBody] = await request(driverDirectUrl, '/drivers');
      assert.equal(dStatus, 403);
      assert.equal(dBody.error, 'Truy cập bị từ chối (dịch vụ nội bộ)');

      const [pStatus, pBody] = await request(paymentDirectUrl, '/payments', {
        rideId: 'r-direct',
        amount: 16000,
        method: 'demo'
      });
      assert.equal(pStatus, 403);
      assert.equal(pBody.error, 'Truy cập bị từ chối (dịch vụ nội bộ)');

      const [rStatus, rBody] = await request(rideDirectUrl, '/quote', {
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 }
      });
      assert.equal(rStatus, 403);
      assert.equal(rBody.error, 'Truy cập bị từ chối (dịch vụ nội bộ)');

      const cust = await loginAs(gwUrl, '0398476100', '123456');

      const [gwDriversStatus, drivers] = await request(gwUrl, '/api/drivers');
      assert.equal(gwDriversStatus, 200);
      assert.ok(drivers.length >= 2);

      const [rideStatus, ride] = await request(
        gwUrl,
        '/api/rides',
        {
          pickup: { lat: 10.7769, lng: 106.7009 },
          destination: { lat: 10.79, lng: 106.71 },
          method: 'demo'
        },
        'POST',
        cust.headers
      );
      assert.equal(rideStatus, 200);
      assert.equal(ride.payment.status, 'AUTHORIZED');

      const [gwRidesStatus, rides] = await request(
        gwUrl,
        `/api/rides?userId=${encodeURIComponent(cust.user.id)}`,
        undefined,
        'GET',
        cust.headers
      );
      assert.equal(gwRidesStatus, 200);
      assert.equal(rides.length, 1);
    } finally {
      await stopProcessTree(proc);
      fs.rmSync(secDir, { recursive: true, force: true });
    }
  });
});
