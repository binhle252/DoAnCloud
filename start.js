/*
 * FILE NÀY LÀM GÌ?
 *   Dùng để chạy nhanh toàn bộ hệ thống trên máy cá nhân (lệnh `npm start`).
 *   Thay vì phải mở 5 cửa sổ terminal để bật từng service, file này tự động
 *   khởi chạy đồng thời 4 microservice (cổng 3001-3004) và 1 API Gateway (cổng 3000).
 *
 * LƯU Ý:
 *   Khi chạy bằng Docker / Heroku, mỗi service chạy độc lập bằng file boot.js
 *   chứ không dùng file này.
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

// Cổng mặc định cho 4 microservice chạy cục bộ
const ports = {
  user: Number(process.env.USER_PORT || 3001),
  driver: Number(process.env.DRIVER_PORT || 3002),
  payment: Number(process.env.PAYMENT_PORT || 3003),
  ride: Number(process.env.RIDE_PORT || 3004)
};

// Sinh CHUNG một INTERNAL_TOKEN + AUTH_SECRET cho cả 5 tiến trình nếu chưa đặt biến môi trường.
// Nhờ vậy chạy `npm start` mà quên cấu hình vẫn an toàn: 4 service nội bộ không bao giờ
// mở cửa "không khóa" cho kẻ ngoài gọi thẳng cổng 3001-3004.
const generatedSecrets = {};
if (!String(process.env.INTERNAL_TOKEN || '').trim()) {
  generatedSecrets.INTERNAL_TOKEN = crypto.randomBytes(24).toString('hex');
}
if (!String(process.env.AUTH_SECRET || '').trim()) {
  generatedSecrets.AUTH_SECRET = crypto.randomBytes(32).toString('hex');
}

// Truyền địa chỉ các service vào biến môi trường để Gateway và Ride biết đường gọi nhau
const serviceEnv = {
  ...process.env,
  ...generatedSecrets,
  USER_URL: process.env.USER_URL || `http://localhost:${ports.user}`,
  DRIVER_URL: process.env.DRIVER_URL || `http://localhost:${ports.driver}`,
  PAYMENT_URL: process.env.PAYMENT_URL || `http://localhost:${ports.payment}`,
  RIDE_URL: process.env.RIDE_URL || `http://localhost:${ports.ride}`
};

// 1. Khởi chạy 4 microservice: user, driver, payment, ride
const jobs = Object.entries(ports).map(([name, port]) =>
  spawn(process.execPath, ['service.js', name], {
    stdio: 'inherit',
    env: { ...serviceEnv, PORT: String(port) }
  })
);

// 2. Khởi chạy API Gateway (mặc định lắng nghe ở cổng 3000)
jobs.push(spawn(process.execPath, ['gateway.js'], { stdio: 'inherit', env: serviceEnv }));

// 3. Một tiến trình con bị chết (ví dụ trùng cổng) -> dừng toàn bộ hệ thống ngay,
//    thay vì để hệ thống chạy "lệch thiếu service" mà người dùng không hay biết.
let shuttingDown = false;
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const p of jobs) {
    try {
      p.kill();
    } catch {
      // tiến trình đã thoát trước đó
    }
  }
  process.exit(code);
}

for (const p of jobs) {
  p.on('exit', code => {
    if (shuttingDown) return;
    console.error(
      `[start] Tiến trình "${p.spawnargs[p.spawnargs.length - 1]}" đã thoát (mã ${code}) -> dừng toàn bộ hệ thống.`
    );
    shutdown(1);
  });
}

// 4. Khi người dùng nhấn Ctrl+C (SIGINT) hoặc hệ điều hành yêu cầu dừng (SIGTERM),
//    tắt sạch cả 5 tiến trình con để tránh bị kẹt cổng cho lần chạy sau.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(0));
}
