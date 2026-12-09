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
    proc = spawn(process.execPath, ['start.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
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
  });

  after(async () => {
    await stopProcessTree(proc);
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('đăng nhập tài khoản mẫu, từ chối sai mật khẩu (401), cấm tự đăng ký admin (403)', async () => {
    const [badStatus] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: 'wrong-password' }
    });
    assert.equal(badStatus, 401);

    const [admRegStatus] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Fake Admin', phone: '0908888888', password: 'password123', role: 'admin' }
    });
    assert.equal(admRegStatus, 403);

    const [loginStatus, loginBody] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
    });
    assert.equal(loginStatus, 200);
    assert.equal(loginBody.user.role, 'customer');
    assert.equal(loginBody.user.passwordHash, undefined);
    assert.ok(loginBody.token);

    const [meStatus, meBody] = await request(baseUrl, '/api/auth/me', {
      token: loginBody.token
    });
    assert.equal(meStatus, 200);
    assert.equal(meBody.user.id, 'demo-customer');
  });

  test('đăng ký tài xế pending -> Admin duyệt/khóa tài xế (RBAC 401/403) và kiểm chứng đặt xe bỏ qua tài xế bị khóa', async () => {
    const [custLoginStatus, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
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

    // Duplicate phone blocked (409)
    const [dupStatus] = await request(baseUrl, '/api/auth/register', {
      body: { name: 'Trung', phone: '0903111222', password: 'driver123', role: 'customer' }
    });
    assert.equal(dupStatus, 409);

    // Pending driver must NOT appear in public approved drivers
    const [pubStatus, pubDrivers] = await request(baseUrl, '/api/drivers');
    assert.equal(pubStatus, 200);
    assert.equal(pubDrivers.some(d => d.id === newDriverId), false);
    assert.equal(pubDrivers.some(d => d.id === 'd3'), false);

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
      body: { phone: '0909000000', password: 'admin123' }
    });
    assert.equal(admStatus, 200);
    assert.equal(admAuth.user.role, 'admin');

    const [allStatus, allDrivers] = await request(baseUrl, '/api/drivers?includeAll=1', {
      token: admAuth.token
    });
    assert.equal(allStatus, 200);
    assert.ok(allDrivers.some(d => d.id === 'd3' && d.approvalStatus === 'pending'));
    assert.ok(allDrivers.some(d => d.id === newDriverId && d.approvalStatus === 'pending'));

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
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7805, lng: 106.6951 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'demo'
      }
    });
    assert.equal(bookStatus, 200);
    assert.notEqual(ride.driver.id, 'd1');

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
  });

  test('vòng đời chuyến tiền mặt (driver_assigned -> in_progress -> completed chốt paid) và hủy chuyến', async () => {
    const [, custAuth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0901000001', password: '123456' }
    });
    const [, d1Auth] = await request(baseUrl, '/api/auth/login', {
      body: { phone: '0902000001', password: '123456' }
    });

    // Book near d1 with cash
    const [rideStatus, ride] = await request(baseUrl, '/api/rides', {
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7806, lng: 106.6952 },
        destination: { lat: 10.795, lng: 106.705 },
        method: 'cash'
      }
    });
    assert.equal(rideStatus, 200);
    assert.equal(ride.driver.id, 'd1');
    assert.equal(ride.status, 'driver_assigned');
    assert.equal(ride.payment.status, 'pay_on_arrival');

    // Customer cannot start trip (403)
    const [custStartStatus] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'in_progress' }
    });
    assert.equal(custStartStatus, 403);

    // Driver d1 starts and completes trip -> payment settles to paid
    const [startStatus, started] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'in_progress' }
    });
    assert.equal(startStatus, 200);
    assert.equal(started.status, 'in_progress');

    const [doneStatus, completed] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'completed' }
    });
    assert.equal(doneStatus, 200);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.payment.status, 'paid');

    // Invalid transition after completion returns 400
    const [reopenStatus] = await request(baseUrl, `/api/rides/${ride.id}/status`, {
      method: 'PATCH',
      token: d1Auth.token,
      body: { status: 'in_progress' }
    });
    assert.equal(reopenStatus, 400);

    // Driver ride query returns rides assigned to d1
    const [drvListStatus, drvRides] = await request(baseUrl, '/api/rides?driverId=d1');
    assert.equal(drvListStatus, 200);
    assert.ok(drvRides.some(r => r.id === ride.id && r.payment.status === 'paid'));

    // Customer cancels a second cash trip -> cancelled + payment cancelled
    const [, ride2] = await request(baseUrl, '/api/rides', {
      body: {
        userId: custAuth.user.id,
        pickup: { lat: 10.7806, lng: 106.6952 },
        destination: { lat: 10.79, lng: 106.71 },
        method: 'cash'
      }
    });
    const [cancelStatus, cancelled] = await request(baseUrl, `/api/rides/${ride2.id}/status`, {
      method: 'PATCH',
      token: custAuth.token,
      body: { status: 'cancelled' }
    });
    assert.equal(cancelStatus, 200);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.payment.status, 'cancelled');
  });
});
