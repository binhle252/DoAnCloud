const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Các tuyến OSRM giả lập trong bộ kiểm thử nằm ở trung tâm TP.HCM.
// Chỉ đặt d1, d2 ở đó trong kho tạm, không thay vị trí thật khi khởi động lại.
function prepareCityDrivers(dir) {
  const file = path.join(dir, 'driver.json');
  if (fs.existsSync(file)) return;
  const [first, second] = require('../services/demo-data').createDemoDrivers();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify([
    { ...first, lat: 10.7805, lng: 106.6951 },
    { ...second, lat: 10.768, lng: 106.688 }
  ]), { flag: 'wx' });
}

// Mở tab như trình duyệt thật cho các ca cần hai tài xế mẫu đang nhận chuyến.
async function connectDrivers(baseUrl) {
  await Promise.all(['0398476103', '0398476104'].map(async phone => {
    const login = await fetch(baseUrl + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, password: '123456' })
    });
    assert.equal(login.status, 200);
    const { token, user } = await login.json();
    const connected = await fetch(baseUrl + '/api/drivers/' + user.driverId + '/presence', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ tabId: 'test-tab-' + user.driverId, active: true })
    });
    assert.equal(connected.status, 200);
    assert.equal((await connected.json()).active, true);
  }));
}

module.exports = { connectDrivers, prepareCityDrivers };
