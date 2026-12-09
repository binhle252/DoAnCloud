# Triển khai Docker, Cloud (Heroku + Neon) & Báo cáo Phần 3 — CloudRide

Tài liệu hướng dẫn từng bước cho **Phần 3** (Docker Compose, triển khai 5 app Heroku + 4 PostgreSQL trên Neon, CI/CD GitHub Actions, kiểm thử tự động và kiểm chứng trình duyệt) đồng bộ với mã nguồn hiện tại của dự án.

---

## 1. Sơ đồ triển khai hệ thống

### 1.1. Môi trường Local / Trình diễn bằng Docker Compose (5 container)

```mermaid
flowchart LR
  User["Trình duyệt (:3000)"] -->|"HTTP :3000"| GW["Container: gateway"]
  subgraph DockerNetwork["Mạng Docker nội bộ (DNS theo tên service)"]
    GW -->|"http://user:3001 (+ x-internal-token)"| US["Container: user"]
    GW -->|"http://driver:3002 (+ x-internal-token)"| DS["Container: driver"]
    GW -->|"http://ride:3004 (+ x-internal-token)"| RS["Container: ride"]
    RS -->|"http://user:3001"| US
    RS -->|"http://driver:3002"| DS
    RS -->|"http://payment:3003"| PS["Container: payment (ẩn bên ngoài)"]
  end
  US --> UV[("Volume: user_data (/data)")]
  DS --> DV[("Volume: driver_data (/data)")]
  PS --> PV[("Volume: payment_data (/data)")]
  RS --> RV[("Volume: ride_data (/data)")]
```

### 1.2. Môi trường Cloud PaaS: 5 App Heroku + 4 Database PostgreSQL trên Neon

```mermaid
flowchart LR
  Browser["Người dùng (HTTPS)"] --> GW["Heroku: n22dccn070-cloudride-gateway"]
  GW -->|"USER_URL + x-internal-token"| US["Heroku: n22dccn070-cloudride-user"]
  GW -->|"DRIVER_URL + x-internal-token"| DS["Heroku: n22dccn070-cloudride-driver"]
  GW -->|"RIDE_URL + x-internal-token"| RS["Heroku: n22dccn070-cloudride-ride"]
  RS -->|"USER_URL + x-internal-token"| US
  RS -->|"DRIVER_URL + x-internal-token"| DS
  RS -->|"PAYMENT_URL + x-internal-token"| PS["Heroku: n22dccn070-cloudride-payment"]

  US -->|"DATABASE_URL (TLS)"| UDB[("Neon Postgres: user_db")]
  DS -->|"DATABASE_URL (TLS)"| DDB[("Neon Postgres: driver_db")]
  PS -->|"DATABASE_URL (TLS)"| PDB[("Neon Postgres: payment_db")]
  RS -->|"DATABASE_URL (TLS)"| RDB[("Neon Postgres: ride_db")]
```

---

## 2. Hướng dẫn chạy & kiểm chứng Docker Compose (Windows PowerShell 5.1)

Chạy từng lệnh (lưu ý PowerShell 5.1 dùng `;` hoặc chạy từng dòng, không dùng `&&`):

```powershell
git clone https://github.com/binhle252/DoAnCloud.git
cd DoAnCloud
docker compose up --build -d
docker compose ps
curl.exe http://localhost:3000/api/health
```

### Các ca kiểm thử xác minh trên Docker

1. **Mở ứng dụng và đặt chuyến (`cash` và `demo`) qua Gateway:**
   - Truy cập `http://localhost:3000`, kiểm tra badge `● Hệ thống sẵn sàng (4/4 dịch vụ)` và đặt thử chuyến `cash` và `demo`.
2. **Xác nhận `Payment Service` không bị mở trực tiếp qua Gateway (`404`):**
   ```powershell
   curl.exe -i -X POST http://localhost:3000/api/payments -H "Content-Type: application/json" -d "{\"rideId\":\"r1\",\"amount\":16000,\"method\":\"demo\"}"
   ```
3. **Kiểm tra cô lập lỗi khi dừng container `payment` (`503`):**
   ```powershell
   docker compose stop payment
   curl.exe -i http://localhost:3000/api/health
   # Thử đặt xe -> trả 503 'Không kết nối được payment service'
   docker compose start payment
   ```
4. **Kiểm tra dữ liệu bền vững qua Docker Volumes (KHÔNG dùng `-v`):**
   ```powershell
   docker compose down
   docker compose up -d
   # Kiểm tra lại dữ liệu người dùng / chuyến đi qua Gateway sau khi container khởi động lại
   curl.exe "http://localhost:3000/api/rides/<RIDE_ID>"
   ```
5. **Lưu log chứng minh giao tiếp Gateway và các service:**
   ```powershell
   docker compose logs gateway
   docker compose logs ride
   ```

---

## 3. Hướng dẫn triển khai lên Cloud: Heroku (5 app) + Neon PostgreSQL (`$0`)

### Bước 3.1. Tạo 4 database tách biệt trên Neon (`$0`)
1. Đăng nhập [Neon](https://neon.tech) (gói Free `$0`, không tốn phí ngay cả khi tắt dyno Heroku).
2. Tạo project `cloudride` và tạo 4 database riêng trong mục **Databases**:
   - `user_db`
   - `driver_db`
   - `payment_db`
   - `ride_db`
3. Lấy 4 chuỗi kết nối `DATABASE_URL` (`postgresql://<user>:<pass>@<host>/<db_name>?sslmode=require`). Mỗi microservice nhận đúng 1 chuỗi `DATABASE_URL` riêng theo nguyên tắc *Database per service*.

### Bước 3.2. Cấu hình biến môi trường cho 5 app Heroku trước khi push

> Lưu ý: Phải thiết lập `SERVICE=...` và các khóa bảo mật trước khi `git push` để `boot.js` khởi động đúng vai trò ngay lần đầu.

```powershell
heroku login

$apps = "n22dccn070-cloudride-user","n22dccn070-cloudride-driver","n22dccn070-cloudride-payment","n22dccn070-cloudride-ride","n22dccn070-cloudride-gateway"
foreach ($a in $apps) { heroku create $a }

# Tạo 2 khóa riêng (KHÔNG commit giá trị thật lên GitHub/báo cáo)
$internalToken = node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
$authSecret = node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

# 1. Cấu hình 3 service nền (user, driver, payment)
heroku config:set SERVICE=user REQUIRE_POSTGRES=1 DATABASE_URL="<NEON_USER_DB_URL>" INTERNAL_TOKEN="$internalToken" AUTH_SECRET="$authSecret" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" -a n22dccn070-cloudride-user
heroku config:set SERVICE=driver REQUIRE_POSTGRES=1 DATABASE_URL="<NEON_DRIVER_DB_URL>" INTERNAL_TOKEN="$internalToken" AUTH_SECRET="$authSecret" RIDE_URL="https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com" -a n22dccn070-cloudride-driver
heroku config:set SERVICE=payment REQUIRE_POSTGRES=1 DATABASE_URL="<NEON_PAYMENT_DB_URL>" INTERNAL_TOKEN="$internalToken" AUTH_SECRET="$authSecret" -a n22dccn070-cloudride-payment

# 2. Cấu hình cho ride
heroku config:set SERVICE=ride REQUIRE_POSTGRES=1 DATABASE_URL="<NEON_RIDE_DB_URL>" INTERNAL_TOKEN="$internalToken" AUTH_SECRET="$authSecret" USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" -a n22dccn070-cloudride-ride

# 3. Cấu hình cho gateway
heroku config:set SERVICE=gateway INTERNAL_TOKEN="$internalToken" USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" RIDE_URL="https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com" -a n22dccn070-cloudride-gateway
```

### Bước 3.3. Gắn git remote và deploy theo thứ tự `user, driver, payment -> ride -> gateway`

```powershell
heroku git:remote -a n22dccn070-cloudride-user -r heroku-user
heroku git:remote -a n22dccn070-cloudride-driver -r heroku-driver
heroku git:remote -a n22dccn070-cloudride-payment -r heroku-payment
heroku git:remote -a n22dccn070-cloudride-ride -r heroku-ride
heroku git:remote -a n22dccn070-cloudride-gateway -r heroku-gateway

git push heroku-user main
git push heroku-driver main
git push heroku-payment main
git push heroku-ride main
git push heroku-gateway main
```

### Bước 3.4. Kiểm chứng trên Cloud

```powershell
curl.exe https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health
curl.exe -i https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com/drivers
curl.exe --% -i -X POST https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com/payments -H "Content-Type: application/json" -d "{\"rideId\":\"r1\",\"amount\":16000,\"method\":\"demo\"}"
```

### Bước 3.5. Tắt dyno ngoài giờ demo và bật lại trước giờ bảo vệ

```powershell
# Tắt cả 5 app để tiết kiệm hạn mức sinh viên
$apps = "n22dccn070-cloudride-user","n22dccn070-cloudride-driver","n22dccn070-cloudride-payment","n22dccn070-cloudride-ride","n22dccn070-cloudride-gateway"
foreach ($a in $apps) { heroku ps:scale web=0 -a $a }

# Bật lại trước buổi bảo vệ 10–15 phút
foreach ($a in $apps) { heroku ps:scale web=1 -a $a }
curl.exe https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health
```

---

## 4. Nội dung kỹ thuật và bằng chứng nghiệm thu

### 4.1. So sánh mô hình triển khai & công nghệ đóng gói
- **Node.js cục bộ vs Docker Compose vs PaaS (Heroku + Neon):**
  - Chạy cục bộ qua `start.js` gom 5 tiến trình trên cùng máy dùng JSON trong `data/`, thuận tiện debug.
  - **Docker Compose** cô lập 5 container non-root (`USER node`, image `node:22-alpine`), gắn `restart: unless-stopped`, `healthcheck`, `condition: service_healthy`, mạng nội bộ Docker và 4 volume (`/data`). Khi ghi JSON cục bộ, `storage.js` ghi ra tệp `.tmp` trước rồi `renameSync` để tránh hỏng dữ liệu nếu container dừng đột ngột.
  - **Heroku PaaS + Neon PostgreSQL** giúp nhà cung cấp hạ tầng lo phần buildpack, HTTPS công khai và định tuyến cổng `PORT`; mỗi microservice kết nối 1 database Neon riêng (`user_db`, `driver_db`, `payment_db`, `ride_db`) đảm bảo nguyên tắc *Database per service*.
- **CI/CD với GitHub Actions (`.github/workflows/ci.yml`):** Sử dụng Node.js 22 chạy tự động `node --check` trên toàn bộ mã nguồn và 6 tệp kiểm thử cùng `npm test` (`121/121`), kiểm tra `docker build` trên Pull Request và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`) khi hợp nhất vào `main`.

### 4.2. An toàn hệ thống, phân quyền và lưu trữ
- **Tách khóa `INTERNAL_TOKEN` và `AUTH_SECRET`:** `INTERNAL_TOKEN` bảo vệ kênh giao tiếp giữa Gateway và 4 service nội bộ (gọi thẳng không có token nhận `403`, trừ `/health`), đồng thời Gateway gắn thêm header `x-via-gateway` để chặn gọi trực tiếp `POST /api/drivers`. `AUTH_SECRET` chịu trách nhiệm riêng cho việc ký và kiểm tra Bearer Token người dùng (HMAC-SHA256).
- **Phân quyền 3 vai trò (RBAC) và chống IDOR:** Hỗ trợ 3 vai trò `customer`, `driver`, `admin`; mật khẩu băm `scryptSync` kèm muối ngẫu nhiên (`salt`); tài khoản quản trị mặc định `admin` / `admin` đọc từ biến môi trường `ADMIN_USERNAME` / `ADMIN_PASSWORD`. Tab **Quản trị** chỉ hiển thị khi đăng nhập `role === 'admin'`; người dùng đăng nhập qua biểu mẫu **Đăng nhập / Đăng ký** chuẩn. Backend kiểm tra quyền sở hữu khi xem/hủy chuyến (chống IDOR trả `403`), ẩn SĐT khi tra cứu `GET /api/users/:id` chưa xác thực và trả `401` nếu tra cứu chuyến của tài khoản đã đăng ký khi thiếu token.
- **Bảo mật và ràng buộc ở PostgreSQL:** Kết nối tới Neon bật TLS mặc định (`rejectUnauthorized: true` trong `storage.js`), tạo sẵn 4 `UNIQUE INDEX` (`idx_cloudride_user_phone`, `idx_cloudride_user_username`, `idx_cloudride_driver_plate`, `idx_cloudride_payment_ride`) và kiểm tra `REQUIRE_POSTGRES=1` / `DYNO` để từ chối khởi động thay vì âm thầm rơi về tệp JSON tạm.
- **Vòng đời chuyến và kiểm soát trạng thái:** Cấm tự nhận chuyến do chính mình đặt, ưu tiên tài xế rảnh, cấm nhảy cóc trạng thái (`driver_assigned → completed` bị chặn `400`), cấm hủy chuyến đang chạy `in_progress`, cấm một tài xế nhận hai chuyến `in_progress` song song, cấm khóa tài xế đang chạy chuyến (`409`), hỗ trợ nộp lại hồ sơ khi bị từ chối (`POST /api/drivers/:id/resubmit`) và chuyển trạng thái thanh toán sang `refunded` (giả lập) khi hủy chuyến `demo`.

### 4.3. Bảng tổng hợp bằng chứng nghiệm thu

| Hạng mục kiểm chứng | Lệnh / Phạm vi kiểm tra | Kết quả thực tế | Bằng chứng |
|---|---|---|---|
| Docker Compose khởi chạy & non-root | `docker compose up -d`, `docker compose ps`, `docker compose exec -T user whoami`, `/api/health` | Các dịch vụ nghiệp vụ `healthy`, `whoami` là `node`, `/api/health` trả `4/4 ok` (`json`) | [01_docker_compose_healthy_nonroot.png](./screenshots/01_docker_compose_healthy_nonroot.png) |
| Docker chặn `/api/payments` (`404`) & cô lập lỗi (`503`) | `POST /api/payments`, `docker compose stop payment`, `GET /api/health` | Gateway chặn `/api/payments` (`404`), dừng `payment` báo `503 degraded` | [02_docker_404_and_503_fault_isolation.png](./screenshots/02_docker_404_and_503_fault_isolation.png) |
| Cloud Heroku + Neon (`/api/health` & bảo mật) | `GET /api/health` trên Heroku, gọi thẳng `driver` thiếu token, `/api/rides` thiếu `userId` | `4/4 ok` (`storage: "postgres"`), gọi thẳng `403`, thiếu `userId` trả `400` | [03_heroku_health_postgres_security.png](./screenshots/03_heroku_health_postgres_security.png) |
| Đặt xe trên Cloud + 4 DB Neon tách biệt | Đặt chuyến trên web Heroku (`cash`, mã `a1d7b23e`), kiểm tra Neon Console (`ride_db`, `cloudride_ride`) | Đặt thành công và lưu bản ghi `JSONB` trên Neon PostgreSQL | [04_heroku_web_booking_success.png](./screenshots/04_heroku_web_booking_success.png), [05a_neon_ride_db_record.png](./screenshots/05a_neon_ride_db_record.png), [05b_neon_four_databases.png](./screenshots/05b_neon_four_databases.png) |
| CI/CD GitHub Actions | Workflow `.github/workflows/ci.yml` trên nhánh `main` và các Pull Request | Job `test` & `docker-build` xanh; `publish-image` lên `ghcr.io` khi vào `main` | [08a_github_actions_runs.png](./screenshots/08a_github_actions_runs.png), [08b_github_pr2_checks.png](./screenshots/08b_github_pr2_checks.png) |
| Bộ kiểm thử tự động toàn dự án | `npm test` (6 tệp kiểm thử: `frontend-quote`, `places`, `integration`, `hardening`, `lifecycle-auth`, `gateway-places`) | **121 / 121 ca đạt**, **0 thất bại**, **5 suites** | Chạy xác minh trực tiếp qua `node --test` |
| Kiểm thử giao diện thực tế trên Chrome | Chrome Desktop (`1280×800`) và Mobile (`390×844`) | Tab Quản trị ẩn mặc định, đăng nhập/xuất `admin`/`admin`, đặt xe `4,19 km` / `42.000 ₫` hiển thị đúng giờ Việt Nam, Mobile không tràn ngang (**0 Console errors / 0 Page Errors**) | Xác minh trực tiếp trên trình duyệt Chrome |

---

## 5. Phạm vi và Hướng phát triển

- **Giới hạn hiện tại (nêu rõ trung thực):**
  - Vị trí tài xế là **tọa độ mô phỏng** (chủ yếu cố định hoặc cập nhật thủ công ở tab Tài xế, không phải GPS thời gian thực từ thiết bị).
  - Quãng đường ước tính tính theo `max(0,5; Haversine × 1,25)`, chưa dùng bộ định tuyến giao thông thực tế.
  - Thanh toán trực tuyến (`demo`) và trạng thái hoàn tiền (`refunded`) khi hủy chuyến là **giả lập**, không phát sinh giao dịch tiền thật.
- **Hướng phát triển tiếp theo:**
  - Nâng cấp theo dõi vị trí tài xế và trạng thái chuyến theo thời gian thực qua WebSocket.
  - Kết nối dịch vụ chỉ đường thực tế và tích hợp cổng thanh toán trực tuyến có khóa chống trùng lặp (`idempotency key`) cùng quy trình đối soát giao dịch.
  - Bổ sung kiểm thử chịu tải đồng thời cao trên môi trường Cloud.
