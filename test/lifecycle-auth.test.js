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
      // fallback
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
      // wait for services
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

describe('CloudRide Auth, RBAC Driver Approval & Ride Lifecycle', () => {
  const baseUrl = 'http://localhost:3240';
  let dataDir;
  let proc;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudride-rbac-'));
    prepareCityDrivers(dataDir);
    proc = spawn(process.execPath, ['start.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DISABLE_OSRM: '1',
        DATA_DIR: dataDir,
        PORT: '3240',
        USER_PORT: '3241',
        DRIVER_PORT: '3242',
        PAYMENT_PORT: '3243',
        RIDE_PORT: '3244'
      },
      stdio: 'ignore'
    });
    assert.ok(await waitForApiHealth(baseUrl), 'Stack RBAC phải sẵn sàng');
    await connectDrivers(baseUrl);
  });

  after(async () => {
    await stopProcessTree(proc);
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('đăng nhập tài khoản mẫu, từ chối sai mật khẩu (401), cấm tự đăng ký admin (403)', async () => {
    const [badStatus] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: 'wrong-password' }
    });
    assert.equal(badStatus, 401);

    const [admRegStatus] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Fake Admin', phone: '0908888888', password: 'password123', role: 'admin' }
    });
    assert.equal(admRegStatus, 403);

    const [loginStatus, loginBody] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });
    assert.equal(loginStatus, 200);
    assert.equal(loginBody.user.role, 'customer');
    assert.equal(loginBody.user.passwordHash, undefined);
    assert.ok(loginBody.token);

    // Kiểm tra liên kết giữa tài khoản đăng nhập và hồ sơ tài xế.
    const [d1Status, d1Login] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476103', password: '123456' }
    });
    assert.equal(d1Status, 200);
    assert.equal(d1Login.user.driverId, 'd1');

    const [d2Status, d2Login] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476104', password: '123456' }
    });
    assert.equal(d2Status, 200);
    assert.equal(d2Login.user.driverId, 'd2');

    const [admSeedStatus, admSeedLogin] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    assert.equal(admSeedStatus, 200);
    assert.equal(admSeedLogin.user.role, 'admin');

    const [meStatus, meBody] = await request(baseUrl, '/api/auth/me', {
      token: loginBody.token
    });
    assert.equal(meStatus, 200);
    assert.equal(meBody.user.id, 'user1');

    // Chuẩn SĐT Grab Việt Nam (10 số đầu 03/05/07/08/09 hoặc +84)
    for (const invalidPhone of ['090123456', '09012345678', '0123456789']) {
      const [badPhoneStatus] = await request(baseUrl, '/api/auth/register', {
        body: { name: 'Sai SĐT', phone: invalidPhone, password: 'password123', role: 'customer' }
      });
      assert.equal(badPhoneStatus, 400, `Phải từ chối SĐT sai chuẩn ${invalidPhone}`);
    }

    const [plus84Status, plus84Body] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Khách +84', phone: '+84 981 234 567', password: 'password123', role: 'customer' }
    });
    assert.equal(plus84Status, 201);
    assert.equal(plus84Body.user.phone, '0981234567');

    const [loginFmtStatus] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '+84 981 234 567', password: 'password123' }
    });
    assert.equal(loginFmtStatus, 200);
  });

  test('đăng ký tài xế pending -> Admin duyệt/khóa tài xế (RBAC 401/403) và kiểm chứng đặt xe bỏ qua tài xế bị khóa', async () => {
    const [custLoginStatus, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });
    assert.equal(custLoginStatus, 200);

    // Register a new driver (defaults to pending)
    const [regStatus, newDrvAuth] = await request(baseUrl, '/api/auth/register', {
      body: {
        name: 'Phạm Tài Xế Mới',
        phone: '0903111222',
        password: 'driver123',
        role: 'driver',
        vehicle: 'Honda Wave RSX',
        plate: '59-D1 888.99'
      }
    });
    assert.equal(regStatus, 201);
    assert.equal(newDrvAuth.user.role, 'driver');
    assert.equal(newDrvAuth.driver.approvalStatus, 'pending');
    const newDriverId = newDrvAuth.driver.id;
    assert.equal(newDriverId, 'd11');
    assert.equal(newDrvAuth.user.id, 'user16');
    assert.equal(newDrvAuth.user.driverId, newDriverId);

    // Duplicate phone blocked (409)
    const [dupStatus] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Trung', phone: '0903111222', password: 'driver123', role: 'customer' }
    });
    assert.equal(dupStatus, 409);

    // Pending driver must NOT appear in public approved drivers
    const [pubStatus, pubDrivers] = await request(baseUrl, '/api/drivers');
    assert.equal(pubStatus, 200);
    assert.equal(pubDrivers.some(d => d.id === newDriverId), false);
    assert.equal(pubDrivers.length, 10);
    assert.ok(pubDrivers.some(d => d.id === 'd3' && d.name === 'Khôi2'));

    // Non-admin blocked from admin endpoints (401/403)
    const [unauthAll] = await request(baseUrl, '/api/drivers?includeAll=1');
    assert.equal(unauthAll, 401);
    const [custApprove] = await request(baseUrl, `/api/drivers/${newDriverId}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { approvalStatus: 'approved' }
    });
    assert.equal(custApprove, 403);

    // Pending driver cannot update location (403)
    const [pendLoc] = await request(baseUrl, `/api/drivers/${newDriverId}/location`, {
      method: 'PATCH',
      token: newDrvAuth.token,
      body: { lat: 10.77, lng: 106.7 }
    });
    assert.equal(pendLoc, 403);

    // Admin login & manage drivers
    const [admStatus, admAuth] = await request(baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: 'admin' }
    });
    assert.equal(admStatus, 200);
    assert.equal(admAuth.user.role, 'admin');

    const [allStatus, allDrivers] = await request(baseUrl, '/api/drivers?includeAll=1', {
      token: admAuth.token
    });
    assert.equal(allStatus, 200);
    assert.ok(allDrivers.some(d => d.id === 'd3' && d.approvalStatus === 'approved'));
    assert.ok(allDrivers.some(d => d.id === newDriverId && d.approvalStatus === 'pending'));
    const pending = allDrivers.find(d => d.id === newDriverId);
    assert.equal(pending.lat, null);
    assert.equal(pending.lng, null);

    // Approve new driver & lock d1
    const [appStatus, appBody] = await request(baseUrl, `/api/drivers/${newDriverId}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'approved' }
    });
    assert.equal(appStatus, 200);
    assert.equal(appBody.approvalStatus, 'approved');

    const [lockStatus, lockBody] = await request(baseUrl, '/api/drivers/d1/status', {
      method: 'PATCH',
      token: admAuth.token,
      body: { approvalStatus: 'locked' }
    });
    assert.equal(lockStatus, 200);
    assert.equal(lockBody.approvalStatus, 'locked');

    // Booking right next to locked d1 must NOT assign locked d1
    const [bookStatus, ride] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      }
    });
    assert.equal(bookStatus, 200);
    assert.equal(ride.status, 'SEARCHING');
    assert.notEqual(ride.offeredDriver.id, 'd1');

    // Unlock d1 back for next test & test driver location update on approved newDriverId
    const [locStatus, locBody] = await request(baseUrl, `/api/drivers/${newDriverId}/location`, {
      method: 'PATCH',
      token: newDrvAuth.token,
      body: { lat: 10.7711, lng: 106.6922 }
    });
    assert.equal(locStatus, 200);
    assert.equal(locBody.lat, 10.7711);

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
    // Dọn chuyến để test sau của custAuth không bị chặn SINGLE_ACTIVE_RIDE
    await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: admAuth.token,
      body: { status: 'CANCELLED' }
    });
  });

  test('vòng đời chuyến tiền mặt (SEARCHING -> ASSIGNED -> ARRIVED -> IN_PROGRESS -> COMPLETED chốt CAPTURED) và hủy chuyến', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476100', password: '123456' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0398476103', password: '123456' }
    });

    // Đặt chuyến gần d1 với tiền mặt -> SEARCHING, offeredDriver là d1, payment PENDING
    const [rideStatus, ride] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        pickup: { lat: 10.7806, lng: 106.6952 },
        destination: { lat: 10.795, lng: 106.705 },
        method: 'cash'
      }
    });
    assert.equal(rideStatus, 200);
    assert.equal(ride.status, 'SEARCHING');
    assert.equal(ride.offeredDriver.id, 'd1');
    assert.equal(ride.payment.status, 'PENDING');

    // Tài xế d1 chấp nhận cuốc -> ASSIGNED
    const [acceptStatus, accepted] = await request(baseUrl, `/api/rides/${ride.id}/respond`, {
      method: 'POST',
      token: d1Auth.token,
      body: { action: 'accept' }
    });
    assert.equal(acceptStatus, 200);
    assert.equal(accepted.status, 'ASSIGNED');
    assert.equal(accepted.driver.id, 'd1');

    // Khách không thể bấm cập nhật ARRIVED / IN_PROGRESS (403)
    const [custStartStatus] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'ARRIVED' }
    });
    assert.equal(custStartStatus, 403);

    // d1 báo Đã đến -> Đã đón khách -> Hoàn thành chuyến -> payment chốt CAPTURED
    const [arrivedStatus, arrived] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'ARRIVED' }
    });
    assert.equal(arrivedStatus, 200);
    assert.equal(arrived.status, 'ARRIVED');

    const [startStatus, started] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'IN_PROGRESS' }
    });
    assert.equal(startStatus, 200);
    assert.equal(started.status, 'IN_PROGRESS');

    const [doneStatus, completed] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'COMPLETED' }
    });
    assert.equal(doneStatus, 200);
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.payment.status, 'CAPTURED');

    // Chuyển sai sau khi hoàn thành trả 409
    const [reopenStatus] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'IN_PROGRESS' }
    });
    assert.equal(reopenStatus, 409);

    // Không có token khi tra cứu danh sách chuyến tài xế -> 401; có token d1 -> thấy chuyến đã CAPTURED
    const [unauthDrvList] = await request(baseUrl, '/api/rides?driverId=d1');
    assert.equal(unauthDrvList, 401);

    const [drvListStatus, drvRides] = await request(baseUrl, '/api/rides?driverId=d1', {
      token: d1Auth.token
    });
    assert.equal(drvListStatus, 200);
    assert.ok(drvRides.some(r => r.id === ride.id && r.payment.status === 'CAPTURED'));

    // Khách hủy chuyến tiền mặt thứ 2 ở SEARCHING -> CANCELLED + payment CANCELLED
    const [, ride2] = await request(baseUrl, '/api/rides', {
      token: custAuth.token,
      body: {
        pickup: { lat: 10.7806, lng: 106.6952 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    const [cancelStatus, cancelled] = await request(baseUrl, `/api/rides/${ride2.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'CANCELLED' }
    });
    assert.equal(cancelStatus, 200);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.payment.status, 'CANCELLED');
  });
});
