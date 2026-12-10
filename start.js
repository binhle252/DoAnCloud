/*
 * FILE NÀY LÀM GÌ?
 *   Dùng để chạy nhanh toàn bộ hệ thống trên máy cá nhân (lệnh `npm start`).
 *   Thay vì phải mở 5 cửa sổ terminal để bật từng service, file này tự động
 *   khởi chạy đồng thời 4 microservice (cổng 3001-3004) và 1 API Gateway (cổng 3000).
 *
 * LƯU Ý:
 *   Khi chạy bằng Docker / Heroku, mỗi service chạy độc lập bằng file boot.js hoặc lệnh riêng
 *   bằng file boot.js chứ không dùng file này.
 */

const { spawn } = require('node:child_process');

// Cổng mặc định cho 4 microservice chạy cục bộ
const ports = {
  user: Number(process.env.USER_PORT || 3001),
  driver: Number(process.env.DRIVER_PORT || 3002),
  payment: Number(process.env.PAYMENT_PORT || 3003),
  ride: Number(process.env.RIDE_PORT || 3004)
};

// Truyền địa chỉ các service vào biến môi trường để Gateway và Ride biết đường gọi nhau
const serviceEnv = {
  ...process.env,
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

// 3. Khi người dùng nhấn Ctrl+C (SIGINT) hoặc hệ điều hành yêu cầu dừng (SIGTERM),
//    tắt sạch cả 5 tiến trình con để tránh bị kẹt cổng cho lần chạy sau.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const p of jobs) p.kill();
    process.exit();
  });
}
