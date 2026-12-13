const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { connectDrivers, prepareCityDrivers } = require('../test-utils/driver-tabs');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function request(baseUrl, pathname, { method, body, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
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

async function waitForApiHealth(baseUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const [status] = await request(baseUrl, '/api/health');
      if (status === 200) return true;
    } catch {
      // wait for stack
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

describe('CloudRide Hardening & Security Adversarial Tests', () => {
  const baseUrl = 'http://localhost:3260';
  let dataDir;
  let proc;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-hardening-'));
    prepareCityDrivers(dataDir);
    proc = spawn(process.execPath, ['start.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DISABLE_OSRM: '1',
        DATA_DIR: dataDir,
        PORT: '3260',
        USER_PORT: '3261',
        DRIVER_PORT: '3262',
        PAYMENT_PORT: '3263',
        RIDE_PORT: '3264'
      },
      stdio: 'ignore'
    });
    assert.ok(await waitForApiHealth(baseUrl), 'Stack hardening phải sẵn sàng');
    await connectDrivers(baseUrl);
  });

  after(async () => {
    await stopProcessTree(proc);
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('Gateway và bốn dịch vụ trả 400 cho đường dẫn sai rồi vẫn phục vụ yêu cầu kế tiếp', async () => {
    for (const port of [3260, 3261, 3262, 3263, 3264]) {
      const origin = 'http://localhost:' + port;
      assert.equal((await request(origin, '//'))[0], 400);
      assert.equal((await request(origin, '/health'))[0], 200);
    }
    assert.equal((await request(baseUrl, '/api/health'))[0], 200);
  });

  test('Pool PostgreSQL xử lý lỗi kết nối rỗi và chỉ ghi mã lỗi', async t => {
    const pg = require('pg');
    const { createStore } = require('../storage');
    const original = { pool: pg.Pool, url: process.env.DATABASE_URL };
    let pool;
    // Tạo Pool thật nhưng không kết nối tới DB. Mô phỏng sự kiện pg phát khi mất kết nối.
    pg.Pool = class extends original.pool {
      constructor(options) {
        super(options);
        pool = this;
      }
    };
    t.after(() => {
      pg.Pool = original.pool;
      if (original.url === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = original.url;
    });
    process.env.DATABASE_URL = 'postgres://localhost/isolated_test';
    const store = createStore('ride');
    const warn = t.mock.method(console, 'warn', () => {});
    pool.emit('error', Object.assign(new Error('private details'), { code: '57P01' }));
    assert.equal(warn.mock.callCount(), 1);
    const output = warn.mock.calls[0].arguments.join(' ');
    assert.match(output, /57P01/);
    assert.doesNotMatch(output, /private details|postgres:\/\//);
    await store.close();
  });

  test('bảo mật, chống IDOR, chặn POST /api/rides khi chưa đăng nhập/sai vai trò & không lộ SĐT', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });
    const [, cust2Reg] = await request(baseUrl, '/api/auth/register', {
      body: {
        name: 'Khách Thứ Hai',
        phone: '0911111199',
        password: 'password123',
        role: 'customer'
      }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476103', password: '123456' }
    });
    const [, d2Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476104', password: '123456' }
    });
    const [, admAuth] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });

    // 0. Đặt xe bắt buộc đăng nhập Khách hàng: không token -> 401; Tài xế / Admin -> 403
    const [anonBook] = await request(baseUrl, '/api/rides', {
      body: { pickup: { lat: 10.7769, lng: 106.7009 }, destination: { lat: 10.79, lng: 106.71 }, method: 'cash' }
    });
    assert.equal(anonBook, 401);

    const [drvBook] = await request(baseUrl, '/api/rides', {
      token: d1Auth.token,
      body: { pickup: { lat: 10.7769, lng: 106.7009 }, destination: { lat: 10.79, lng: 106.71 }, method: 'cash' }
    });
    assert.equal(drvBook, 403);

    const [admBook] = await request(baseUrl, '/api/rides', {
      token: admAuth.token,
      body: { pickup: { lat: 10.7769, lng: 106.7009 }, destination: { lat: 10.79, lng: 106.71 }, method: 'cash' }
    });
    assert.equal(admBook, 403);

    // 1. Chặn người lạ / khách spam POST /api/drivers qua Gateway
    const [anonDrvStatus] = await request(baseUrl, '/api/drivers', {
      body: { name: 'Spam', vehicle: 'Wave', plate: '59-Z1 999.99' }
    });
    assert.equal(anonDrvStatus, 401);

    const [custDrvStatus] = await request(baseUrl, '/api/drivers', {
      token: custAuth.token,
      body: { name: 'Spam', vehicle: 'Wave', plate: '59-Z1 999.99' }
    });
    assert.equal(custDrvStatus, 403);

    // 2. Che tọa độ GPS & biển số tài xế khi chưa đăng nhập qua Gateway; Admin / chính tài xế xem được đầy đủ
    const [pubDrvListStatus, pubDrvList] = await request(baseUrl, '/api/drivers');
    assert.equal(pubDrvListStatus, 200);
    assert.ok(pubDrvList.length >= 2);
    assert.equal(pubDrvList[0].lat, undefined);
    assert.equal(pubDrvList[0].lng, undefined);
    assert.equal(pubDrvList[0].plate, undefined);

    const [pubD1Status, pubD1] = await request(baseUrl, '/api/drivers/d1');
    assert.equal(pubD1Status, 200);
    assert.equal(pubD1.lat, undefined);
    assert.equal(pubD1.lng, undefined);
    assert.equal(pubD1.locationCooldownUntil, undefined);

    const [selfD1Status, selfD1] = await request(baseUrl, '/api/drivers/d1', { token: d1Auth.token });
    assert.equal(selfD1Status, 200);
    assert.equal(typeof selfD1.lat, 'number');
    assert.equal(typeof selfD1.lng, 'number');

    // ID dễ đoán, không trả hồ sơ nếu chưa đăng nhập.
    const [pubUserStatus, pubUser] = await request(baseUrl, '/api/users/user1');
    assert.equal(pubUserStatus, 401);
    assert.equal(pubUser.name, undefined);
    assert.equal(pubUser.phone, undefined);
    const [adminUserStatus, adminUser] = await request(baseUrl, '/api/users/user1', { token: admAuth.token });
    assert.equal(adminUserStatus, 200);
    assert.equal(adminUser.id, custAuth.user.id);
    assert.equal(adminUser.passwordHash, undefined);

    // 3. Không có token tra cứu lịch sử của user đã đăng ký -> 401
    const [unauthUserRides] = await request(baseUrl, '/api/rides?userId=user1');
    assert.equal(unauthUserRides, 401);

    // 4. Chống IDOR: Khách không xem được profile, danh sách chuyến, chi tiết/hủy chuyến người khác
    const [idorUser] = await request(baseUrl, '/api/users/user14', { token: custAuth.token });
    assert.equal(idorUser, 403);

    const [idorList] = await request(baseUrl, '/api/rides?userId=user14', { token: custAuth.token });
    assert.equal(idorList, 403);

    const [idorDrvList] = await request(baseUrl, '/api/rides?driverId=d1', { token: custAuth.token });
    assert.equal(idorDrvList, 403);

    // Tạo 1 chuyến thuộc Khách 1 rồi thử dùng không token (401), Khách 2 (403) và Tài xế chưa nhận d2 (403)
    const [custRideStatus, custRide] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      }
    });
    assert.equal(custRideStatus, 200);

    const [anonRideDetail] = await request(baseUrl, `/api/rides/${custRide.id}`);
    assert.equal(anonRideDetail, 401);

    const [idorRideDetail] = await request(baseUrl, `/api/rides/${custRide.id}`, {
      token: cust2Reg.token
    });
    assert.equal(idorRideDetail, 403);

    const [idorCancel] = await request(baseUrl, `/api/rides/${custRide.id}/status`, {
      method: 'PATCH',
      token: cust2Reg.token,
      body: { status: 'CANCELLED' }
    });
    assert.equal(idorCancel, 403);

    const [unassignedDrvDetail] = await request(baseUrl, `/api/rides/${custRide.id}`, {
      token: d2Auth.token
    });
    assert.equal(unassignedDrvDetail, 403);

    // Chủ chuyến & Admin xem/hủy hợp lệ (200)
    const [ownerRideDetail] = await request(baseUrl, `/api/rides/${custRide.id}`, {
      token: custAuth.token
    });
    assert.equal(ownerRideDetail, 200);

    const [admRideDetail] = await request(baseUrl, `/api/rides/${custRide.id}`, {
      token: admAuth.token
    });
    assert.equal(admRideDetail, 200);

    const [admCancelStatus] = await request(baseUrl, `/api/rides/${custRide.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { status: 'CANCELLED' }
    });
    assert.equal(admCancelStatus, 200);

    // 5. Chặn SQLi, ký tự điều khiển, trùng biển số, tắt guest /api/users qua Gateway & có security headers
    const gwRes = await fetch(`${baseUrl}/health`);
    assert.equal(gwRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(gwRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(gwRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(gwRes.headers.get('content-security-policy') || '', /default-src 'self'/);

    const [sqliLoginStatus] = await request(baseUrl, '/api/auth/login', {
      body: { phone: "' OR '1'='1", password: "' OR '1'='1" }
    });
    assert.equal(sqliLoginStatus, 401);

    const [guestDisabledStatus] = await request(baseUrl, '/api/users', {
      body: { name: 'Guest Spam' }
    });
    assert.equal(guestDisabledStatus, 403);

    const [ctrlNameStatus] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Bad\nName', phone: '0911111197', password: 'password123', role: 'customer' }
    });
    assert.equal(ctrlNameStatus, 400);

    const [dupPlateStatus] = await request(baseUrl, '/api/auth/register', {
      body: {
        name: 'Tài xế trùng biển',
        phone: '0907777111',
        password: 'password123',
        role: 'driver',
        vehicle: 'Honda SH',
        plate: '59-a1   234.56'
      }
    });
    assert.equal(dupPlateStatus, 409);

    // Đảm bảo d1 cũng không xem được lịch sử của d2
    const [d1IdorD2] = await request(baseUrl, '/api/rides?driverId=d2', { token: d1Auth.token });
    assert.equal(d1IdorD2, 403);
  });

  test('luồng từ chối (rejected) -> nộp lại hồ sơ & chặn khóa tài xế đang chạy chuyến', async () => {
    const [, admAuth] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476103', password: '123456' }
    });
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });

    // 1. Đăng ký tài xế mới -> Admin từ chối -> Tài xế nộp lại -> Admin duyệt
    const [regStatus, drvAuth] = await request(baseUrl, '/api/auth/register', {
      body: {
        name: 'Tài xế Cần Sửa',
        phone: '0905556667',
        password: 'password123',
        role: 'driver',
        vehicle: 'Sirius',
        plate: '59-X1 111.22'
      }
    });
    assert.equal(regStatus, 201);

    // Kể cả tài xế đã duyệt cũng không được tra vị trí, biển số của đồng nghiệp.
    for (const auth of [drvAuth, d1Auth]) {
      for (const url of ['/api/drivers', '/api/drivers?onlineOnly=1']) {
        const [status, list] = await request(baseUrl, url, { token: auth.token });
        assert.equal(status, 200);
        assert.ok(list.some(d => d.id === 'd2'));
        assert.ok(list.every(d => !('lat' in d || 'lng' in d || 'plate' in d)));
      }
      assert.equal((await request(baseUrl, '/api/drivers?includeAll=1', { token: auth.token }))[0], 403);
    }
    const [, adminList] = await request(baseUrl, '/api/drivers', { token: admAuth.token });
    assert.ok(adminList.some(d => d.id === 'd2' && d.plate && Number.isFinite(d.lat) && Number.isFinite(d.lng)));

    const [rejStatus, rejBody] = await request(baseUrl, `/api/drivers/${drvAuth.driver.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'rejected', note: 'Biển số mờ' }
    });
    assert.equal(rejStatus, 200);
    assert.equal(rejBody.approvalStatus, 'rejected');
    assert.equal(rejBody.note, 'Biển số mờ');

    const [resubStatus, resubBody] = await request(
      baseUrl,
      `/api/drivers/${drvAuth.driver.id}/resubmit`,
      {
        method: 'POST',
        token: drvAuth.token,
        body: { vehicle: 'Honda Vision 2025', plate: '59-X1 111.33' }
      }
    );
    assert.equal(resubStatus, 200);
    assert.equal(resubBody.approvalStatus, 'pending');
    assert.equal(resubBody.plate, '59-X1 111.33');
    assert.equal(resubBody.note, undefined);

    // 2. Tài xế phải giữ quyền cập nhật chuyến từ lúc nhận đến khi kết thúc.
    const [rideStatus, ride] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    assert.equal(rideStatus, 200);
    assert.equal(ride.status, 'SEARCHING');
    assert.equal(ride.offeredDriver.id, 'd1');

    const [accepted] = await request(baseUrl, `/api/rides/${ride.id}/respond`, {
      method: 'POST',
      token: d1Auth.token,
      body: { action: 'accept' }
    });
    assert.equal(accepted, 200);
    for (const status of ['ASSIGNED', 'ARRIVED', 'IN_PROGRESS']) {
      if (status !== 'ASSIGNED') {
        const [moved] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
          method: 'PATCH', token: d1Auth.token, body: { status }
        });
        assert.equal(moved, 200);
      }
      for (const approvalStatus of ['locked', 'rejected', 'pending']) {
        const [changed] = await request(baseUrl, '/api/drivers/d1/status', {
          method: 'PATCH', token: admAuth.token, body: { approvalStatus }
        });
        assert.equal(changed, 409, `Không cho đổi hồ sơ thành ${approvalStatus} khi đang ${status}`);
      }
    }

    // Hoàn thành chuyến xong mới dọn sạch & thử khóa tài xế có token cũ -> cấm cả hủy chuyến (403)
    await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'COMPLETED' }
    });

    const [, rideForLock] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    const [lockAfterStatus] = await request(baseUrl, '/api/drivers/d1/status', {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'locked' }
    });
    assert.equal(lockAfterStatus, 200);

    const [lockedCancelStatus] = await request(baseUrl, `/api/rides/${rideForLock.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'CANCELLED' }
    });
    assert.equal(lockedCancelStatus, 403);

    // Mở khóa d1 (kèm bật online lại) và hủy dọn chuyến
    await request(baseUrl, '/api/drivers/d1/status', {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'approved' }
    });
    await request(baseUrl, '/api/drivers/d1/availability', {
      method: 'PATCH',
      token: admAuth.token,
      body: { isOnline: true }
    });
    await request(baseUrl, `/api/rides/${rideForLock.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { status: 'CANCELLED' }
    });
  });

  test('vòng đời chuyến chặt chẽ: cấm tài xế đặt chuyến, cấm nhảy cóc, cấm chạy 2 chuyến & hoàn tiền demo khi hủy', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476103', password: '123456' }
    });

    // 1. Tài khoản tài xế d1 không được đặt chuyến (403)
    const [drvBookStatus] = await request(baseUrl, '/api/rides', {
      token: d1Auth.token,
      body: {
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    assert.equal(drvBookStatus, 403);

    // 2. Gửi giá giả price: 1, fare: 1 từ client -> server bỏ qua, tính đúng giá thật
    const [quoteStatus, quote] = await request(baseUrl, '/api/quote', {
      body: { pickup: { lat: 10.7805, lng: 106.6951 }, destination: { lat: 10.795, lng: 106.705 } }
    });
    assert.equal(quoteStatus, 200);

    const [tamperStatus, tamperedRide] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.795, lng: 106.705 },
        method: 'demo',
        price: 1,
        fare: 1,
        distanceKm: 0.01
      }
    });
    assert.equal(tamperStatus, 200);
    assert.equal(tamperedRide.fare, quote.fare);
    assert.equal(tamperedRide.distanceKm, quote.distanceKm);
    assert.equal(tamperedRide.offeredDriver.id, 'd1');

    await request(baseUrl, `/api/rides/${tamperedRide.id}/respond`, {
      method: 'POST',
      token: d1Auth.token,
      body: { action: 'accept' }
    });

    // 3. Cấm nhảy cóc ASSIGNED -> COMPLETED (409)
    const [skipStepStatus] = await request(baseUrl, `/api/rides/${tamperedRide.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'COMPLETED' }
    });
    assert.equal(skipStepStatus, 409);

    // 4. Hủy chuyến trả trước `demo` (đang AUTHORIZED) -> trạng thái thanh toán chuyển `REFUNDED`
    const [refundCancelStatus, refundedRide] = await request(
      baseUrl,
      `/api/rides/${tamperedRide.id}/status`,
      {
        method: 'PATCH',
        token: custAuth.token,
        body: { status: 'CANCELLED' }
      }
    );
    assert.equal(refundCancelStatus, 200);
    assert.equal(refundedRide.status, 'CANCELLED');
    assert.equal(refundedRide.payment.status, 'REFUNDED');

    // 5. Kiểm tra chặn 1 tài xế chạy 2 chuyến `IN_PROGRESS` và chặn khách hủy khi `IN_PROGRESS` (403)
    const [, r1] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    assert.equal(r1.offeredDriver.id, 'd1');
    await request(baseUrl, `/api/rides/${r1.id}/respond`, {
      method: 'POST',
      token: d1Auth.token,
      body: { action: 'accept' }
    });
    await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'ARRIVED' }
    });
    const [startR1] = await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'IN_PROGRESS' }
    });
    assert.equal(startR1, 200);

    // Đăng ký tài xế ở xa (ngoài bán kính 5 km), duyệt xong thử từ chối hộ chuyến ở Quận 1 -> bị chặn 403
    const [, farDrvAuth] = await request(baseUrl, '/api/auth/register', {
      body: {
        name: 'Tài xế Ở Xa',
        phone: '0905556668',
        password: 'password123',
        role: 'driver',
        vehicle: 'Wave Alpha',
        plate: '59-X9 222.33',
        lat: 21.0285,
        lng: 105.8542
      }
    });
    const [, admAuth2] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    await request(baseUrl, `/api/drivers/${farDrvAuth.driver.id}/status`, {
      method: 'PATCH',
      token: admAuth2.token,
      body: { approvalStatus: 'approved' }
    });
    await request(baseUrl, `/api/drivers/${farDrvAuth.driver.id}/presence`, {
      token: farDrvAuth.token, body: { tabId: 'far-driver', active: true }
    });
    await request(baseUrl, `/api/drivers/${farDrvAuth.driver.id}/availability`, {
      method: 'PATCH',
      token: farDrvAuth.token,
      body: { isOnline: true }
    });

    // Khách cố hủy chuyến r1 đang chạy IN_PROGRESS -> 403; tài xế ngoài vùng thử từ chối hộ -> 403
    const [custCancelRunning] = await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'CANCELLED' }
    });
    assert.equal(custCancelRunning, 403);

    // Đang có r1 IN_PROGRESS -> chính custAuth đặt tiếp r2 bị chặn 409 (SINGLE_ACTIVE_RIDE mặc định)
    const [dupBookStatus] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.792, lng: 106.712 },
        method: 'cash'
      }
    });
    assert.equal(dupBookStatus, 409);

    // Khách thứ 2 đặt chuyến r2: phải tự động bỏ qua d1 đang bận r1 và mời d2; tài xế ở xa không được reject hộ r2 (403)
    const [, cust2Auth] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Khách Hai Chuyến', phone: '0911111198', password: 'password123', role: 'customer' }
    });
    const [r2Status, r2] = await request(baseUrl, '/api/rides', {
      token: cust2Auth.token,
      body: {
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.792, lng: 106.712 },
        method: 'cash'
      }
    });
    assert.equal(r2Status, 200);
    assert.notEqual(r2.offeredDriver.id, 'd1');

    const [farRejectStatus] = await request(baseUrl, `/api/rides/${r2.id}/respond`, {
      method: 'POST',
      token: farDrvAuth.token,
      body: { action: 'reject' }
    });
    assert.equal(farRejectStatus, 403);

    // Dọn sạch r1 và r2
    await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'COMPLETED' }
    });
    await request(baseUrl, `/api/rides/${r2.id}/status`, {
      method: 'PATCH',
      token: cust2Auth.token,
      body: { status: 'CANCELLED' }
    });
  });

  test('biến môi trường Cloud: ENABLE_DEMO_LOGIN=false và REQUIRE_POSTGRES=1 không rơi về JSON', async () => {
    // 1. REQUIRE_POSTGRES=1 thiếu DATABASE_URL phải thoát lỗi ngay
    const exitCode = await new Promise(resolve => {
      const child = spawn(process.execPath, ['service.js', 'user'], {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: '', REQUIRE_POSTGRES: '1', PORT: '3269' },
        stdio: 'ignore'
      });
      child.on('exit', code => resolve(code));
    });
    assert.notEqual(exitCode, 0);

    // 2. ENABLE_DEMO_LOGIN=false -> /api/config trả demoLoginEnabled: false
    const gwUrl = 'http://localhost:3265';
    const gwProc = spawn(process.execPath, ['gateway.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: '3265', ENABLE_DEMO_LOGIN: 'false' },
      stdio: 'ignore'
    });
    try {
      for (let i = 0; i < 40; i++) {
        try {
          const [st] = await request(gwUrl, '/health');
          if (st === 200) break;
        } catch {
          // wait
        }
        await new Promise(r => setTimeout(r, 80));
      }
      const [cfgStatus, cfg] = await request(gwUrl, '/api/config');
      assert.equal(cfgStatus, 200);
      assert.deepEqual(cfg, { demoLoginEnabled: false });
    } finally {
      await stopProcessTree(gwProc);
    }
  });

  test('đăng nhập admin/admin, ẩn tab Quản trị mặc định, bỏ Vào nhanh và đổi dấu & sang và', async () => {
    // 1. Đăng nhập admin/admin bằng cả field username lẫn phone
    const [uLoginStatus, uLogin] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    assert.equal(uLoginStatus, 200);
    assert.equal(uLogin.user.role, 'admin');
    assert.equal(uLogin.user.username, 'admin');
    assert.equal(uLogin.user.passwordHash, undefined);
    assert.ok(uLogin.token);

    const [pLoginStatus, pLogin] = await request(baseUrl, '/api/auth/login', {
      body: { phone: 'admin', password: 'admin' }
    });
    assert.equal(pLoginStatus, 200);
    assert.equal(pLogin.user.id, 'user14');

    const [badAdminStatus] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'wrong' }
    });
    assert.equal(badAdminStatus, 401);

    // 2. Tài khoản user14 không token vẫn bị chặn xem lịch sử (401)
    const [unauthAdminRides] = await request(baseUrl, '/api/rides?userId=user14');
    assert.equal(unauthAdminRides, 401);

    // 3. Kiểm tra HTML & portal.js: khóa cổng đăng nhập mặc định, ẩn tab Quản trị mặc định, bỏ ô nhập tên #name, không còn Vào nhanh hay & trong UI
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const portalJs = fs.readFileSync(path.join(ROOT, 'public', 'portal.js'), 'utf8');
    assert.match(html, /id="appWorkspace"[^>]*hidden/);
    assert.match(html, /id="authModal"[^>]*auth-gate-mode/);
    assert.match(html, /id="authClose"[^>]*hidden/);
    assert.match(html, /id="adminTabBtn"[^>]*hidden/);
    assert.equal(html.includes('id="name"'), false);
    assert.ok(html.includes('Lịch sử và Giao dịch'));
    assert.equal(html.includes('&amp;'), false);
    assert.equal(html.includes('demoQuickGrid'), false);
    assert.equal(html.includes('Vào nhanh'), false);
    assert.equal(portalJs.includes('Vào nhanh'), false);
    assert.equal(portalJs.includes('DEMO_ACCOUNTS'), false);
    assert.equal(/\s&\s/.test(portalJs), false);
  });

  test('storage đồng bộ tài khoản demo mới khi nâng cấp dữ liệu cũ nhưng vẫn giữ user tự đăng ký', async () => {
    const upgradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-seed-sync-'));
    fs.writeFileSync(
      path.join(upgradeDir, 'user.json'),
      JSON.stringify([
        { id: 'user1', name: 'Cũ', phone: '0901000001', role: 'customer', passwordHash: 'old:hash' },
        { id: 'user4', name: 'Cũ', phone: '0902000001', role: 'driver', driverId: 'd1', passwordHash: 'old:hash' },
        { id: 'custom-user-1', name: 'Khách Tự Đăng Ký', phone: '0988777666', role: 'customer', passwordHash: 'keep:hash' }
      ])
    );

    const userProc = spawn(process.execPath, ['service.js', 'user'], {
      cwd: ROOT,
      env: { ...process.env, DATA_DIR: upgradeDir, PORT: '3268' },
      stdio: 'ignore'
    });

    try {
      for (let i = 0; i < 40; i++) {
        try {
          const [st] = await request('http://localhost:3268', '/health');
          if (st === 200) break;
        } catch {
          // wait
        }
        await new Promise(r => setTimeout(r, 80));
      }
      const savedUsers = JSON.parse(fs.readFileSync(path.join(upgradeDir, 'user.json'), 'utf8'));
      assert.equal(savedUsers.find(u => u.id === 'user1')?.phone, '0398476100');
      assert.equal(savedUsers.find(u => u.id === 'user4')?.phone, '0398476103');
      assert.equal(savedUsers.find(u => u.id === 'user5')?.phone, '0398476104');
      assert.equal(savedUsers.find(u => u.id === 'user14')?.username, 'admin');
      assert.equal(savedUsers.find(u => u.id === 'custom-user-1')?.phone, '0988777666');
    } finally {
      await stopProcessTree(userProc);
      fs.rmSync(upgradeDir, { recursive: true, force: true });
    }
  });
});
