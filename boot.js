/*
 * FILE NÀY LÀM GÌ?
 *   Là điểm khởi động chung (entrypoint) khi triển khai lên Docker, Heroku hoặc Kubernetes.
 *   Mỗi container chỉ chạy lệnh `node boot.js`, sau đó đọc biến môi trường `SERVICE`
 *   để quyết định chạy cổng Gateway hay 1 trong 4 Microservice.
 *
 * LIÊN KẾT:
 *   - SERVICE=gateway                      -> chạy file gateway.js
 *   - SERVICE=user | driver | payment | ride -> chạy file service.js kèm tên dịch vụ
 */

const service = (process.env.SERVICE || '').trim().toLowerCase();

if (service === 'gateway') {
  // Khởi động API Gateway (cổng tiếp nhận request từ người dùng và phục vụ web)
  require('./gateway.js');
} else if (['user', 'driver', 'payment', 'ride'].includes(service)) {
  // Gán tên dịch vụ vào argv[2] giống như chạy lệnh `node service.js <tên>`
  process.argv[2] = service;
  require('./service.js');
} else {
  // Báo lỗi và thoát ngay nếu cấu hình thiếu hoặc sai tên dịch vụ
  console.error('Biến môi trường SERVICE phải là một trong: user, driver, payment, ride, gateway');
  process.exit(1);
}
