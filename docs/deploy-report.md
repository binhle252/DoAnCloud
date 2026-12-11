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

1. **Mở ứng dụng, đăng nhập và đặt chuyến (`cash` và `demo`) qua Gateway:**
   - Truy cập `http://localhost:3000`, đăng nhập bằng tài khoản khách mẫu `0911111111` / `123456` trên cổng Đăng nhập bắt buộc, chọn điểm đón/điểm đến và kiểm tra báo giá OSRM rồi đặt thử chuyến `cash` và `demo`; kiểm tra tab **Tài xế** (`0922222222` / `123456`) và tab **Quản trị và Hệ thống** (`admin` / `admin`).
2. **Xác nhận `Payment Service` không bị mở trực tiếp qua Gateway (`404`) và `/api/rides` yêu cầu đăng nhập (`401`):**
   ```powershell
   curl.exe -i -X POST http://localhost:3000/api/payments -H "Content-Type: application/json" -d "{\"rideId\":\"r1\",\"amount\":16000,\"method\":\"demo\"}"
   curl.exe -i -X POST http://localhost:3000/api/rides -H "Content-Type: application/json" -d "{\"pickup\":{\"lat\":10.7769,\"lng\":106.7009},\"destination\":{\"lat\":10.79,\"lng\":106.71},\"method\":\"cash\"}"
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
   # Đăng nhập lại trên web hoặc gửi kèm Bearer token để kiểm tra dữ liệu chuyến đi vẫn còn sau khi container khởi động lại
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

# 2. Cấu hình cho ride (kèm thông số điều phối mặc định có thể tinh chỉnh qua env)
heroku config:set SERVICE=ride REQUIRE_POSTGRES=1 DATABASE_URL="<NEON_RIDE_DB_URL>" INTERNAL_TOKEN="$internalToken" AUTH_SECRET="$authSecret" OFFER_TIMEOUT_MS=45000 DEMO_SPAWN=1 MAX_DRIVER_MATCH_RADIUS_KM=15 MAX_RIDE_DISTANCE_KM=50 SIM_SPEED_MULTIPLIER=10 USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" -a n22dccn070-cloudride-ride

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
  - **Docker Compose** cô lập 5 container non-root (`USER node`, image `node:22-alpine`, `Dockerfile` mặc định `CMD ["node", "boot.js"]`), sao chép đầy đủ `routing.js` và `services/`, gắn `restart: unless-stopped`, `healthcheck`, `condition: service_healthy`, mạng nội bộ Docker và 4 volume (`/data`). Khi ghi JSON cục bộ, `storage.js` ghi ra tệp `.tmp` trước rồi `renameSync` để tránh hỏng dữ liệu nếu container dừng đột ngột.
  - **Heroku PaaS + Neon PostgreSQL** giúp nhà cung cấp hạ tầng lo phần buildpack, HTTPS công khai và định tuyến cổng `PORT`; mỗi microservice kết nối 1 database Neon riêng (`user_db`, `driver_db`, `payment_db`, `ride_db`) đảm bảo nguyên tắc *Database per service* (giữ mỗi service `1` dyno `web=1` để đồng bộ với khóa chống tranh chấp trong tiến trình). Khi khởi động trên Neon, `storage.js` tự đồng bộ lại 4 tài khoản demo chuẩn (`0911111111`, `0922222222`, `0922222223`, `admin`) nếu dữ liệu cũ còn bản ghi demo trước đó, đồng thời không ghi đè người dùng tự đăng ký.
- **CI/CD với GitHub Actions (`.github/workflows/ci.yml`):** Sử dụng Node.js 22 chạy tự động `node --check` trên toàn bộ mã nguồn (kể cả `routing.js`, `services/*.js`) và 7 tệp kiểm thử cùng `npm test` (`133/133`), kiểm tra `docker build` trên Pull Request và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`) khi hợp nhất vào `main`.

### 4.2. An toàn hệ thống, phân quyền và lưu trữ
- **Tách khóa `INTERNAL_TOKEN` và `AUTH_SECRET`, bổ sung hardening biên:** `INTERNAL_TOKEN` bảo vệ kênh nội bộ (gọi thẳng không token nhận `403`, trừ `/health`), Gateway gắn `x-via-gateway` và chỉ tin `x-request-id` chuẩn `req-...`; `AUTH_SECRET` tách riêng hoàn toàn (không fallback sang `INTERNAL_TOKEN`). Bật sẵn `rate-limit` cho `/api/auth/login`, `/api/places*`, `/api/route`; tắt `POST /api/users` qua Gateway (`403`); che GPS/biển số tài xế ở `GET /api/drivers*`; ẩn topology `/api/health` và mảng `events` với non-admin; bổ sung security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Content-Security-Policy`).
- **Bắt buộc đăng nhập, RBAC 3 vai trò và chống IDOR:** Hỗ trợ 3 vai trò `customer`, `driver`, `admin`; chuẩn số điện thoại Grab VN 10 số; mật khẩu băm `scrypt` bất đồng bộ kèm muối ngẫu nhiên (`salt`); tài khoản quản trị mặc định `admin` / `admin` đọc từ biến môi trường `ADMIN_USERNAME` / `ADMIN_PASSWORD`. Giao diện khóa chặt bằng màn hình **Đăng nhập / Đăng ký** ngay từ đầu (`#appWorkspace` ẩn khi chưa đăng nhập), tab **Quản trị và Hệ thống** chỉ hiển thị khi đăng nhập `role === 'admin'`; buộc đăng nhập Khách hàng mới gọi được `POST /api/rides` (`401`/`403`) và mặc định giới hạn 1 chuyến đang mở (`SINGLE_ACTIVE_RIDE=1`, trả `409` nếu đặt chồng). Backend kiểm tra quyền sở hữu khi xem/hủy chuyến (chống IDOR trả `403`).
- **Bảo mật và ràng buộc ở PostgreSQL:** Kết nối tới Neon bật TLS mặc định (`rejectUnauthorized: true` trong `storage.js`), khóa hàng `SELECT ... FOR UPDATE` trong `update()` chống ghi đè đồng thời, tạo sẵn 4 `UNIQUE INDEX` (`idx_cloudride_user_phone`, `idx_cloudride_user_username`, `idx_cloudride_driver_plate`, `idx_cloudride_payment_ride`) và kiểm tra `REQUIRE_POSTGRES=1` / `DYNO` để từ chối khởi động thay vì âm thầm rơi về tệp JSON tạm.
- **Hai State Machine & Eventual Consistency:** Chuyến đi (`SEARCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` / `CANCELLED`) và Thanh toán (`PENDING → CAPTURED | CANCELLED`, `AUTHORIZED → CAPTURED | REFUNDED`) đều kiểm soát bằng bảng chuyển trạng thái chuẩn (`409` nếu nhảy cóc), Broadcast ai nhận trước được trước, lazy timeout `45s`, cooldown đổi vị trí tài xế `5s` (`429`), và giữ nguyên tính nhất quán cuối cùng khi Payment Service gián đoạn lúc hoàn thành chuyến (`retry-payment`).

### 4.3. Bảng tổng hợp bằng chứng nghiệm thu

| Hạng mục kiểm chứng | Lệnh / Phạm vi kiểm tra | Kết quả thực tế | Bằng chứng |
|---|---|---|---|
| Docker Compose khởi chạy & non-root | `docker compose up -d`, `docker compose ps`, `docker compose exec -T user whoami`, `/api/health` | Các dịch vụ nghiệp vụ `healthy`, `whoami` là `node`, `/api/health` trả `4/4 ok` (`json`) | [01_docker_compose_healthy_nonroot.png](./screenshots/01_docker_compose_healthy_nonroot.png) |
| Docker chặn `/api/payments` (`404`) & cô lập lỗi (`503`) | `POST /api/payments`, `docker compose stop payment`, `GET /api/health` | Gateway chặn `/api/payments` (`404`), dừng `payment` báo `503 degraded` | [02_docker_404_and_503_fault_isolation.png](./screenshots/02_docker_404_and_503_fault_isolation.png) |
| Cloud Heroku + Neon (`/api/health` & bảo mật) | `GET /api/health` trên Heroku, gọi thẳng `driver` thiếu token | `4/4 ok` (`storage: "postgres"`), gọi thẳng `403` | [03_heroku_health_postgres_security.png](./screenshots/03_heroku_health_postgres_security.png) |
| Đặt xe trên Cloud + 4 DB Neon tách biệt | Đặt chuyến trên web Heroku, kiểm tra Neon Console (`ride_db`, `cloudride_ride`) | Đặt thành công và lưu bản ghi `JSONB` trên Neon PostgreSQL | [04_heroku_web_booking_success.png](./screenshots/04_heroku_web_booking_success.png), [05a_neon_ride_db_record.png](./screenshots/05a_neon_ride_db_record.png), [05b_neon_four_databases.png](./screenshots/05b_neon_four_databases.png) |
| CI/CD GitHub Actions | Workflow `.github/workflows/ci.yml` trên nhánh `main` và các Pull Request | Job `test` & `docker-build` xanh; `publish-image` lên `ghcr.io` khi vào `main` | [08a_github_actions_runs.png](./screenshots/08a_github_actions_runs.png), [08b_github_pr2_checks.png](./screenshots/08b_github_pr2_checks.png) |
| Bộ kiểm thử tự động toàn dự án | `npm test` (7 tệp kiểm thử: `frontend-quote`, `places`, `integration`, `hardening`, `lifecycle-auth`, `state-machine-osrm`, `gateway-places`) | **133 / 133 ca đạt**, **0 thất bại**, **6 suites** | Chạy xác minh trực tiếp qua `node --test` |
| Kiểm thử giao diện thực tế trên Chrome | Chrome tại `http://localhost:3000` (cổng Đăng nhập, `0911111111`, `0922222222`, `0922222223`, `admin`) | Mở web khóa ở cổng Đăng nhập, đăng nhập `0911111111` vào xem tuyến OSRM (`0,86 km` / `19.000 ₫`), đặt/hủy chuyến sạch sẽ, 4 vai trò đúng tab (**0 Console errors / 0 Page Errors / 0 lỗi CSP**) | Xác minh trực tiếp trên trình duyệt Chrome |

---

## 5. Phạm vi và Hướng phát triển

- **Giới hạn hiện tại (nêu rõ trung thực):**
  - Vị trí tài xế và chuyển động xe dọc tuyến đường được **mô phỏng trên máy chủ** (tính nội suy theo thời gian nhân hệ số `SIM_SPEED_MULTIPLIER`, không phải GPS thiết bị thật).
  - Thanh toán trực tuyến (`demo`) và các trạng thái `AUTHORIZED` / `CAPTURED` / `REFUNDED` là **giả lập**, không phát sinh giao dịch tiền thật.
- **Hướng phát triển tiếp theo:**
  - Nâng cấp theo dõi vị trí tài xế và trạng thái chuyến theo thời gian thực hai chiều qua WebSocket/SSE.
  - Tích hợp cổng thanh toán trực tuyến thực tế có khóa chống trùng lặp (`idempotency key`) cùng quy trình đối soát giao dịch.
  - Bổ sung kiểm thử chịu tải đồng thời cao trên môi trường Cloud.
