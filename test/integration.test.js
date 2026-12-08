const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function request(baseUrl, pathname, body, method) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
  const text = await res.text();
  return [res.status, text ? JSON.parse(text) : {}];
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
  return spawn(process.execPath, ['start.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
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

  test('health check gateway + 4 service và ẩn Payment Service khỏi gateway', async () => {
    const [gwStatus, gwBody] = await request(baseUrl, '/health');
    assert.equal(gwStatus, 200);
    assert.deepEqual(gwBody, { service: 'gateway', status: 'ok' });

    const [apiStatus, apiBody] = await request(baseUrl, '/api/health');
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

  test('tính giá tối thiểu 0.5 km (16.000đ) và gán đúng tài xế gần nhất', async () => {
    const [shortStatus, shortQuote] = await request(baseUrl, '/api/quote', {
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.7774, lng: 106.7012 }
    });
    assert.equal(shortStatus, 200);
    assert.equal(shortQuote.distanceKm, 0.5);
    assert.equal(shortQuote.fare, 16000);

    const [, user] = await request(baseUrl, '/api/users', { name: 'Khoa' });

    const [s1, rideNearD1] = await request(baseUrl, '/api/rides', {
      userId: user.id,
      pickup: { lat: 10.7806, lng: 106.6952 },
      destination: { lat: 10.79, lng: 106.71 },
      method: 'demo'
    });
    assert.equal(s1, 200);
    assert.equal(rideNearD1.driver.id, 'd1');

    const [s2, rideNearD2] = await request(baseUrl, '/api/rides', {
      userId: user.id,
      pickup: { lat: 10.7681, lng: 106.6881 },
      destination: { lat: 10.79, lng: 106.71 },
      method: 'cash'
    });
    assert.equal(s2, 200);
    assert.equal(rideNearD2.driver.id, 'd2');
  });

  test('đặt xe thanh toán giả lập (demo): khớp giá báo, trạng thái paid và tra cứu được', async () => {
    const pickup = { lat: 10.7769, lng: 106.7009 };
    const destination = { lat: 10.79, lng: 106.71 };

    const [userStatus, user] = await request(baseUrl, '/api/users', { name: '  An  ' });
    assert.equal(userStatus, 200);
    assert.equal(user.name, 'An');

    const [getUserStatus, fetchedUser] = await request(baseUrl, `/api/users/${user.id}`);
    assert.equal(getUserStatus, 200);
    assert.deepEqual(fetchedUser, user);

    const [quoteStatus, quote] = await request(baseUrl, '/api/quote', { pickup, destination });
    assert.equal(quoteStatus, 200);
    assert.ok(quote.fare >= 16000);

    const [rideStatus, ride] = await request(baseUrl, '/api/rides', {
      userId: user.id,
      pickup,
      destination,
      method: 'demo'
    });
    assert.equal(rideStatus, 200);
    assert.equal(ride.fare, quote.fare);
    assert.equal(ride.distanceKm, quote.distanceKm);
    assert.equal(ride.status, 'driver_assigned');
    assert.equal(ride.payment.method, 'demo');
    assert.equal(ride.payment.status, 'paid');
    assert.equal(ride.payment.amount, quote.fare);

    const [savedStatus, saved] = await request(baseUrl, `/api/rides/${ride.id}`);
    assert.equal(savedStatus, 200);
    assert.equal(saved.id, ride.id);
    assert.equal(saved.payment.status, 'paid');

    const [noUserListStatus, noUserListBody] = await request(baseUrl, '/api/rides');
    assert.equal(noUserListStatus, 400);
    assert.equal(noUserListBody.error, 'Vui lòng cung cấp userId để tra cứu danh sách chuyến đi');

    const [listStatus, userRides] = await request(baseUrl, `/api/rides?userId=${encodeURIComponent(user.id)}`);
    assert.equal(listStatus, 200);
    assert.equal(userRides.length, 1);
    assert.equal(userRides[0].id, ride.id);

    const utf8Name = 'Nguyễn Thị Ơn — Quận 1';
    const [utf8Status, utf8User] = await request(baseUrl, '/api/users', { name: utf8Name });
    assert.equal(utf8Status, 200);
    assert.equal(utf8User.name, utf8Name);
  });

  test('đặt xe thanh toán tiền mặt (cash): khớp giá báo và trạng thái pay_on_arrival', async () => {
    const pickup = { lat: 10.772, lng: 106.698 };
    const destination = { lat: 10.785, lng: 106.705 };

    const [, user] = await request(baseUrl, '/api/users', { name: 'Bình' });
    const [, quote] = await request(baseUrl, '/api/quote', { pickup, destination });

    const [rideStatus, ride] = await request(baseUrl, '/api/rides', {
      userId: user.id,
      pickup,
      destination,
      method: 'cash'
    });

    assert.equal(rideStatus, 200);
    assert.equal(ride.fare, quote.fare);
    assert.equal(ride.status, 'driver_assigned');
    assert.equal(ride.payment.method, 'cash');
    assert.equal(ride.payment.status, 'pay_on_arrival');

    const [savedStatus, saved] = await request(baseUrl, `/api/rides/${ride.id}`);
    assert.equal(savedStatus, 200);
    assert.equal(saved.payment.status, 'pay_on_arrival');
  });

  test('trả 404 rõ ràng khi người dùng, tài xế hoặc chuyến đi không tồn tại', async () => {
    const [bookStatus, bookBody] = await request(baseUrl, '/api/rides', {
      userId: 'user-khong-ton-tai',
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.79, lng: 106.71 },
      method: 'cash'
    });
    assert.equal(bookStatus, 404);
    assert.equal(bookBody.error, 'Không tìm thấy người dùng');

    const [userStatus, userBody] = await request(baseUrl, '/api/users/khong-ton-tai');
    assert.equal(userStatus, 404);
    assert.equal(userBody.error, 'Không tìm thấy người dùng');

    const [driverStatus, driverBody] = await request(baseUrl, '/api/drivers/khong-ton-tai');
    assert.equal(driverStatus, 404);
    assert.equal(driverBody.error, 'Không tìm thấy tài xế');

    const [rideStatus, rideBody] = await request(baseUrl, '/api/rides/khong-ton-tai');
    assert.equal(rideStatus, 404);
    assert.equal(rideBody.error, 'Không tìm thấy chuyến đi');
  });

  test('trả lỗi 400/413 rõ ràng khi dữ liệu đầu vào sai', async () => {
    const [emptyNameStatus, emptyNameBody] = await request(baseUrl, '/api/users', { name: '   ' });
    assert.equal(emptyNameStatus, 400);
    assert.equal(emptyNameBody.error, 'Vui lòng nhập tên hợp lệ');

    const [longNameStatus, longNameBody] = await request(baseUrl, '/api/users', { name: 'a'.repeat(81) });
    assert.equal(longNameStatus, 400);
    assert.equal(longNameBody.error, 'Vui lòng nhập tên hợp lệ');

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

    const [, user] = await request(baseUrl, '/api/users', { name: 'Chi' });

    const [badMethodStatus, badMethodBody] = await request(baseUrl, '/api/rides', {
      userId: user.id,
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.79, lng: 106.71 },
      method: 'card'
    });
    assert.equal(badMethodStatus, 400);
    assert.equal(badMethodBody.error, 'Thông tin chuyến đi không hợp lệ');

    const [badUserIdStatus, badUserIdBody] = await request(baseUrl, '/api/rides', {
      userId: 12345,
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.79, lng: 106.71 },
      method: 'cash'
    });
    assert.equal(badUserIdStatus, 400);
    assert.equal(badUserIdBody.error, 'Thông tin chuyến đi không hợp lệ');

    const [badJsonStatus, badJsonBody] = await request(baseUrl, '/api/users', '{bad-json', 'POST');
    assert.equal(badJsonStatus, 400);
    assert.equal(badJsonBody.error, 'Dữ liệu JSON không hợp lệ');

    const [largeStatus, largeBody] = await request(
      baseUrl,
      '/api/users',
      JSON.stringify({ name: 'x'.repeat(11000) }),
      'POST'
    );
    assert.equal(largeStatus, 413);
    assert.equal(largeBody.error, 'Dữ liệu quá lớn');
  });
});

describe('CloudRide persistence & fault isolation', () => {
  test('dữ liệu user và ride được lưu bền vững sau khi khởi động lại hệ thống', async () => {
    const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-persist-'));
    const persistUrl = 'http://localhost:3195';
    const secondUrl = 'http://localhost:3230';
    let first = spawnStack(persistDir, 3195);
    let second;

    try {
      assert.ok(await waitForApiHealth(persistUrl));
      const [, user] = await request(persistUrl, '/api/users', { name: 'Lan' });
      const [rideStatus, ride] = await request(persistUrl, '/api/rides', {
        userId: user.id,
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      });
      assert.equal(rideStatus, 200);

      await stopProcessTree(first);
      first = null;

      second = spawnStack(persistDir, 3230);
      assert.ok(await waitForApiHealth(secondUrl));

      const [userAfterStatus, userAfter] = await request(secondUrl, `/api/users/${user.id}`);
      assert.equal(userAfterStatus, 200);
      assert.equal(userAfter.name, 'Lan');

      const [rideAfterStatus, rideAfter] = await request(secondUrl, `/api/rides/${ride.id}`);
      assert.equal(rideAfterStatus, 200);
      assert.equal(rideAfter.id, ride.id);
      assert.equal(rideAfter.payment.status, 'paid');
      assert.equal(rideAfter.driver.id, ride.driver.id);
    } finally {
      await stopProcessTree(first);
      await stopProcessTree(second);
      fs.rmSync(persistDir, { recursive: true, force: true });
    }
  });

  test('báo lỗi 503 rõ ràng và không lưu chuyến mồ côi khi Payment Service gặp sự cố', async () => {
    const faultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-fault-'));
    const faultUrl = 'http://localhost:3210';
    const env = {
      ...process.env,
      DATA_DIR: faultDir,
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

      const [healthStatus, health] = await request(faultUrl, '/api/health');
      assert.equal(healthStatus, 503);
      assert.equal(health.status, 'degraded');
      assert.equal(health.services.payment, 'unreachable');

      const [, user] = await request(faultUrl, '/api/users', { name: 'Minh' });
      const [bookStatus, bookBody] = await request(faultUrl, '/api/rides', {
        userId: user.id,
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      });

      assert.equal(bookStatus, 503);
      assert.equal(bookBody.error, 'Không kết nối được payment service');

      const [listStatus, rides] = await request(faultUrl, `/api/rides?userId=${encodeURIComponent(user.id)}`);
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
    const gwUrl = 'http://localhost:3220';
    const userDirectUrl = 'http://localhost:3221';
    const driverDirectUrl = 'http://localhost:3222';
    const paymentDirectUrl = 'http://localhost:3223';
    const rideDirectUrl = 'http://localhost:3224';
    const env = {
      ...process.env,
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

      const [gwUserStatus, user] = await request(gwUrl, '/api/users', { name: 'Huy' });
      assert.equal(gwUserStatus, 200);

      const [gwDriversStatus, drivers] = await request(gwUrl, '/api/drivers');
      assert.equal(gwDriversStatus, 200);
      assert.ok(drivers.length >= 2);

      const [rideStatus, ride] = await request(gwUrl, '/api/rides', {
        userId: user.id,
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      });
      assert.equal(rideStatus, 200);
      assert.equal(ride.payment.status, 'paid');

      const [gwRidesStatus, rides] = await request(gwUrl, `/api/rides?userId=${encodeURIComponent(user.id)}`);
      assert.equal(gwRidesStatus, 200);
      assert.equal(rides.length, 1);
    } finally {
      await stopProcessTree(proc);
      fs.rmSync(secDir, { recursive: true, force: true });
    }
  });
});
