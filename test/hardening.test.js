const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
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
    proc = spawn(process.execPath, ['start.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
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
  });

  after(async () => {
    await stopProcessTree(proc);
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('bảo mật, chống IDOR, chặn POST /api/drivers không quyền & không lộ SĐT khi thiếu token', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0902000001', password: '123456' }
    });
    const [, admAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0909000000', password: 'admin123' }
    });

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

    // 2. Không có token tra cứu user đăng ký -> không được lộ phone hay passwordHash
    const [pubUserStatus, pubUser] = await request(baseUrl, '/api/users/demo-customer');
    assert.equal(pubUserStatus, 200);
    assert.equal(pubUser.phone, undefined);
    assert.equal(pubUser.passwordHash, undefined);
    assert.equal(pubUser.driverId, undefined);

    // 3. Không có token tra cứu lịch sử của user đã đăng ký -> 401
    const [unauthUserRides] = await request(baseUrl, '/api/rides?userId=demo-customer');
    assert.equal(unauthUserRides, 401);

    // 4. Chống IDOR: Khách không xem được profile, danh sách chuyến, chi tiết chuyến người khác
    const [idorUser] = await request(baseUrl, '/api/users/demo-admin', { token: custAuth.token });
    assert.equal(idorUser, 403);

    const [idorList] = await request(baseUrl, '/api/rides?userId=demo-admin', { token: custAuth.token });
    assert.equal(idorList, 403);

    const [idorDrvList] = await request(baseUrl, '/api/rides?driverId=d1', { token: custAuth.token });
    assert.equal(idorDrvList, 403);

    // Tạo 1 chuyến thuộc tài khoản Admin rồi thử dùng token Khách xem chi tiết -> 403
    const [admRideStatus, admRide] = await request(baseUrl, '/api/rides', {
      token: admAuth.token,
      body: {
        userId: admAuth.user.id,
        pickup: { lat: 10.7769, lng: 106.7009 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      }
    });
    assert.equal(admRideStatus, 200);

    const [idorRideDetail] = await request(baseUrl, `/api/rides/${admRide.id}`, {
      token: custAuth.token
    });
    assert.equal(idorRideDetail, 403);

    // Admin xem ngược lại thì hợp lệ (200)
    const [admRideDetail] = await request(baseUrl, `/api/rides/${admRide.id}`, {
      token: admAuth.token
    });
    assert.equal(admRideDetail, 200);

    // Dọn chuyến của Admin để d1/d2 rảnh cho các test sau
    await request(baseUrl, `/api/rides/${admRide.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { status: 'cancelled' }
    });

    // 5. Chặn SQLi & ký tự điều khiển & trùng biển số
    const [sqliLoginStatus] = await request(baseUrl, '/api/auth/login', {
      body: { phone: "' OR '1'='1", password: "' OR '1'='1" }
    });
    assert.equal(sqliLoginStatus, 401);

    const [ctrlNameStatus] = await request(baseUrl, '/api/users', {
      body: { name: 'Bad\nName' }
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
      body: { phone: '0909000000', password: 'admin123' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0902000001', password: '123456' }
    });
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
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

    // 2. Chặn khóa tài xế đang có chuyến `in_progress` (409)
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
    assert.equal(ride.driver.id, 'd1');

    await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'in_progress' }
    });

    const [lockRunningStatus] = await request(baseUrl, '/api/drivers/d1/status', {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'locked' }
    });
    assert.equal(lockRunningStatus, 409);

    // Hoàn thành chuyến xong mới dọn sạch & thử khóa tài xế có token cũ -> cấm cả hủy chuyến (403)
    await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'completed' }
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
      body: { status: 'cancelled' }
    });
    assert.equal(lockedCancelStatus, 403);

    // Mở khóa d1 và hủy dọn chuyến
    await request(baseUrl, '/api/drivers/d1/status', {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'approved' }
    });
    await request(baseUrl, `/api/rides/${rideForLock.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { status: 'cancelled' }
    });
  });

  test('vòng đời chuyến chặt chẽ: cấm tự nhận chuyến, cấm nhảy cóc, cấm chạy 2 chuyến & hoàn tiền demo khi hủy', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0902000001', password: '123456' }
    });

    // 1. Tài khoản tài xế d1 đặt xe ngay vị trí d1 -> không được tự gán d1
    const [selfRideStatus, selfRide] = await request(baseUrl, '/api/rides', {
      token: d1Auth.token,
      body: {
        userId: d1Auth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    assert.equal(selfRideStatus, 200);
    assert.notEqual(selfRide.driver.id, 'd1');

    // Hủy selfRide để cả d1 và d2 trở về trạng thái rảnh trước các bước sau
    await request(baseUrl, `/api/rides/${selfRide.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'cancelled' }
    });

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
    assert.equal(tamperedRide.driver.id, 'd1');

    // 3. Cấm nhảy cóc driver_assigned -> completed (400)
    const [skipStepStatus] = await request(baseUrl, `/api/rides/${tamperedRide.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'completed' }
    });
    assert.equal(skipStepStatus, 400);

    // 4. Hủy chuyến trả trước `demo` -> trạng thái thanh toán chuyển `refunded`
    const [refundCancelStatus, refundedRide] = await request(
      baseUrl,
      `/api/rides/${tamperedRide.id}/status`,
      {
        method: 'PATCH',
        token: custAuth.token,
        body: { status: 'cancelled' }
      }
    );
    assert.equal(refundCancelStatus, 200);
    assert.equal(refundedRide.status, 'cancelled');
    assert.equal(refundedRide.payment.status, 'refunded');

    // 5. Đặt 2 chuyến để kiểm chứng ưu tiên tài xế rảnh, và đặt chuyến thứ 3 gắn cho d1 để test chặn chạy 2 chuyến cùng lúc
    const [, r1] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    assert.equal(r1.driver.id, 'd1');

    // Khi d1 đã có chuyến r1, chuyến r2 ưu tiên chuyển cho tài xế khác đang rảnh (d2)
    const [, r2] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.792, lng: 106.712 },
        method: 'cash'
      }
    });
    assert.notEqual(r2.driver.id, 'd1');

    // Khi tất cả tài xế đều đã có chuyến gán, chuyến r3 sát d1 sẽ được gán cho d1
    const [, r3] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.794, lng: 106.714 },
        method: 'cash'
      }
    });
    assert.equal(r3.driver.id, 'd1');

    const [startR1] = await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'in_progress' }
    });
    assert.equal(startR1, 200);

    // Khách cố hủy chuyến r1 đang chạy -> 400
    const [custCancelRunning] = await request(baseUrl, `/api/rides/${r1.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'cancelled' }
    });
    assert.equal(custCancelRunning, 400);

    // d1 cố bắt đầu chuyến r3 trong khi đang chạy r1 -> 409
    const [secondRunning] = await request(baseUrl, `/api/rides/${r3.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'in_progress' }
    });
    assert.equal(secondRunning, 409);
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
    assert.equal(pLogin.user.id, 'default-admin');

    const [badAdminStatus] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'wrong' }
    });
    assert.equal(badAdminStatus, 401);

    // 2. Tài khoản default-admin không token vẫn bị chặn xem lịch sử (401)
    const [unauthAdminRides] = await request(baseUrl, '/api/rides?userId=default-admin');
    assert.equal(unauthAdminRides, 401);

    // 3. Kiểm tra HTML & portal.js: ẩn tab Quản trị mặc định, không còn Vào nhanh hay & trong UI
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const portalJs = fs.readFileSync(path.join(ROOT, 'public', 'portal.js'), 'utf8');
    assert.match(html, /id="adminTabBtn"[^>]*hidden/);
    assert.ok(html.includes('Lịch sử và Giao dịch'));
    assert.equal(html.includes('&amp;'), false);
    assert.equal(html.includes('demoQuickGrid'), false);
    assert.equal(html.includes('Vào nhanh'), false);
    assert.equal(portalJs.includes('Vào nhanh'), false);
    assert.equal(portalJs.includes('DEMO_ACCOUNTS'), false);
    assert.equal(/\s&\s/.test(portalJs), false);
  });
});
