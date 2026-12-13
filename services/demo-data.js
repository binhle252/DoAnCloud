// Dữ liệu cho bản demo CloudRide của nhóm 8. Vị trí chỉ dùng lúc tạo hồ sơ.
// Driver Service tính trạng thái trực tuyến từ lựa chọn nhận chuyến và các tab còn mở.
const customers = [
  ['Sơn', '0398476100'],
  ['Bình', '0398476101'],
  ['Khôi', '0398476102']
];

// Các điểm mô phỏng quanh PTIT TP.HCM, 97 Man Thiện.
// Mỗi hàng gồm tên, số điện thoại, phương tiện, biển số, vĩ độ và kinh độ.
const drivers = [
  ['Sơn2',  '0398476103', 'Honda Vision',     '59-A1 234.56', 10.84825, 106.78695],
  ['Bình2', '0398476104', 'Yamaha Grande',    '59-B2 456.78', 10.84785, 106.78716],
  ['Khôi2', '0398476105', 'Honda Air Blade',  '59-C3 789.01', 10.84878, 106.78672],
  ['test1', '0398476106', 'Honda Wave',       '59-D1 800.01', 10.84736, 106.78749],
  ['test2', '0398476107', 'Yamaha Sirius',    '59-D1 800.02', 10.84916, 106.78648],
  ['test3', '0398476108', 'Honda Lead',       '59-D1 800.03', 10.84694, 106.78778],
  ['test4', '0398476109', 'Yamaha Janus',     '59-D1 800.04', 10.84968, 106.78623],
  ['test5', '0398476110', 'Honda Future',     '59-D1 800.05', 10.84655, 106.78805],
  ['test6', '0398476111', 'Honda Vision',     '59-D1 800.06', 10.85021, 106.78596],
  ['test7', '0398476112', 'Yamaha Grande',    '59-D1 800.07', 10.84615, 106.78836]
];

function createDemoDrivers() {
  return drivers.map(([name, , vehicle, plate, lat, lng], index) => ({
    id: 'd' + (index + 1), name, vehicle, plate, lat, lng,
    approvalStatus: 'approved', isOnline: true
  }));
}

// Chỉ User Service băm mật khẩu. Mỗi tài khoản mẫu có salt riêng, cố định
// để khởi động lại không ghi đè bản ghi nếu chưa có gì thay đổi.
function createDemoUsers(hashPassword, adminUsername, adminPassword, demoPassword) {
  const users = [];
  // Giữ salt cũ để việc đánh số lại không làm đổi mật khẩu đang lưu.
  function addUser(profile, password, salt) {
    users.push({
      id: 'user' + (users.length + 1),
      ...profile,
      passwordHash: hashPassword(password, 'cloudride-salt-' + salt)
    });
  }
  customers.forEach(([name, phone], index) => {
    const salt = index === 0 ? 'demo-customer' : 'demo-customer-' + (index + 1);
    addUser({ name, phone, role: 'customer' }, demoPassword, salt);
  });
  drivers.forEach(([name, phone], index) => {
    const driverId = 'd' + (index + 1);
    addUser({ name, phone, role: 'driver', driverId }, demoPassword, 'demo-driver-' + driverId);
  });
  addUser({ name: 'Quản trị viên', username: adminUsername, role: 'admin' }, adminPassword, 'admin-default');
  return users;
}

module.exports = { createDemoDrivers, createDemoUsers };
