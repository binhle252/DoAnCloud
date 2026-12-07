# Triển khai Docker, Cloud (Heroku + Neon) & Báo cáo Phần 3 — CloudRide

Tài liệu hướng dẫn từng bước cho **Phần 3** (Docker Compose, triển khai 5 app Heroku + 4 PostgreSQL trên Neon, CI/CD GitHub Actions) kèm nội dung lý thuyết sẵn sàng ghép vào báo cáo Word & slide.

---

## 1. Sơ đồ triển khai hệ thống

### 1.1. Môi trường Local / Trình diễn bằng Docker Compose (5 container)

```mermaid
flowchart LR
  User["Trình duyệt (:3000)"] -->|"HTTP :3000"| GW["Container: gateway"]
  subgraph DockerNetwork["Mạng Docker nội bộ (DNS theo tên service)"]
    GW -->|"http://user:3001"| US["Container: user"]
    GW -->|"http://driver:3002"| DS["Container: driver"]
    GW -->|"http://ride:3004"| RS["Container: ride"]
    RS -->|"http://user:3001"| US
    RS -->|"http://driver:3002"| DS
    RS -->|"http://payment:3003"| PS["Container: payment (ẩn bên ngoài)"]
  end
  US --> UV[("Volume: user_data")]
  DS --> DV[("Volume: driver_data")]
  PS --> PV[("Volume: payment_data")]
  RS --> RV[("Volume: ride_data")]
```

### 1.2. Môi trường Cloud PaaS: 5 App Heroku + 4 Database PostgreSQL trên Neon

```mermaid
flowchart LR
  Browser["Người dùng (HTTPS)"] --> GW["Heroku: n22dccn070-cloudride-gateway"]
  GW -->|"USER_URL"| US["Heroku: n22dccn070-cloudride-user"]
  GW -->|"DRIVER_URL"| DS["Heroku: n22dccn070-cloudride-driver"]
  GW -->|"RIDE_URL"| RS["Heroku: n22dccn070-cloudride-ride"]
  RS -->|"USER_URL"| US
  RS -->|"DRIVER_URL"| DS
  RS -->|"PAYMENT_URL + x-internal-token"| PS["Heroku: n22dccn070-cloudride-payment"]

  US -->|"DATABASE_URL"| UDB[("Neon Postgres: user_db")]
  DS -->|"DATABASE_URL"| DDB[("Neon Postgres: driver_db")]
  PS -->|"DATABASE_URL"| PDB[("Neon Postgres: payment_db")]
  RS -->|"DATABASE_URL"| RDB[("Neon Postgres: ride_db")]
```

---

## 2. Hướng dẫn chạy & kiểm chứng Docker Compose (Windows PowerShell 5.1)

Chạy từng lệnh (lưu ý PowerShell 5.1 dùng `;` hoặc chạy từng dòng, không dùng `&&`):

```powershell
git clone <url-repo>
cd DoAnCloud
docker compose up --build -d
docker compose ps
curl.exe http://localhost:3000/api/health
```

### Các ca kiểm thử bắt buộc trên Docker (chụp ảnh màn hình làm bằng chứng)

1. **Tạo user, báo giá, đặt xe (`cash` và `demo`) qua Gateway:**
   - Mở `http://localhost:3000` trên trình duyệt, kiểm tra badge `● Hệ thống sẵn sàng (4/4 dịch vụ)` và đặt 1 chuyến `cash`, 1 chuyến `demo`.
2. **Xác nhận `Payment Service` không bị mở trực tiếp qua Gateway (`404`):**
   ```powershell
   curl.exe -i -X POST http://localhost:3000/api/payments -H "Content-Type: application/json" -d "{\"rideId\":\"r1\",\"amount\":16000,\"method\":\"demo\"}"
   ```
3. **Kiểm tra cô lập lỗi khi dừng container `payment` (`503`):**
   ```powershell
   docker compose stop payment
   curl.exe -i http://localhost:3000/api/health
   # Thử đặt xe trên web hoặc API -> trả 503 'Không kết nối được payment service'
   docker compose start payment
   ```
4. **Kiểm tra dữ liệu bền vững qua Docker Volumes (KHÔNG dùng `-v`):**
   ```powershell
   docker compose down
   docker compose up -d
   curl.exe http://localhost:3000/api/rides
   ```
   *(Phải thấy lại danh sách chuyến đã đặt trước khi `down`.)*
5. **Lưu log chứng minh giao tiếp Gateway và các service:**
   ```powershell
   docker compose logs gateway
   docker compose logs ride
   ```

---

## 3. Hướng dẫn triển khai lên Cloud: Heroku (5 app) + Neon PostgreSQL (`$0`)

### Bước 3.1. Tạo 4 database tách biệt trên Neon (`$0`)
1. Đăng nhập [Neon](https://neon.tech) bằng GitHub/email (gói Free `$0`, không tốn tiền ngay cả khi tắt dyno Heroku).
2. Tạo 1 project tên `cloudride`, sau đó vào mục **Databases** tạo 4 database riêng:
   - `user_db`
   - `driver_db`
   - `payment_db`
   - `ride_db`
3. Lấy 4 chuỗi kết nối (Connection String có dạng `postgresql://user:pass@ep-xxx.neon.tech/<db_name>?sslmode=require`). Mỗi service dùng **1 chuỗi `DATABASE_URL` ứng với database riêng** (đảm bảo nguyên tắc *Database per service* — Lab 10 & 11).

### Bước 3.2. Tạo 5 app Heroku và cấu hình trước khi push

> Lưu ý: Phải đặt `heroku config:set SERVICE=...` **trước** khi `git push` để `boot.js` nhận đúng service ngay lần khởi động đầu tiên.

```powershell
heroku login

$apps = "n22dccn070-cloudride-user","n22dccn070-cloudride-driver","n22dccn070-cloudride-payment","n22dccn070-cloudride-ride","n22dccn070-cloudride-gateway"
foreach ($a in $apps) { heroku create $a }

# 1. Cấu hình biến môi trường cho 3 service nền (user, driver, payment)
heroku config:set SERVICE=user DATABASE_URL="<NEON_USER_DB_URL>" -a n22dccn070-cloudride-user
heroku config:set SERVICE=driver DATABASE_URL="<NEON_DRIVER_DB_URL>" -a n22dccn070-cloudride-driver
heroku config:set SERVICE=payment DATABASE_URL="<NEON_PAYMENT_DB_URL>" INTERNAL_TOKEN="cloudride-secret-2026" -a n22dccn070-cloudride-payment

# 2. Cấu hình cho ride (trỏ tới 3 service trên, không có dấu / cuối)
heroku config:set SERVICE=ride DATABASE_URL="<NEON_RIDE_DB_URL>" INTERNAL_TOKEN="cloudride-secret-2026" USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" -a n22dccn070-cloudride-ride

# 3. Cấu hình cho gateway (trỏ tới cả 4 service)
heroku config:set SERVICE=gateway USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" RIDE_URL="https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com" -a n22dccn070-cloudride-gateway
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

*(Nếu code đang ở nhánh khác, dùng `git push heroku-user <ten-nhanh>:main`.)*

### Bước 3.4. Kiểm chứng trên Cloud & lưu bằng chứng (chụp lúc đang bật)

```powershell
# Kiểm tra /health từng app
curl.exe https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com/health
curl.exe https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com/health
curl.exe https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com/health
curl.exe https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com/health

# Kiểm tra Gateway tổng hợp: status=ok, 4/4 services ok, storage=postgres
curl.exe https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health

# Chứng minh Payment bị chặn truy cập trực tiếp (403 vì thiếu INTERNAL_TOKEN)
curl.exe --% -i -X POST https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com/payments -H "Content-Type: application/json" -d "{\"rideId\":\"r1\",\"amount\":16000,\"method\":\"demo\"}"

# Thử tắt riêng payment trên Cloud -> Gateway báo 503 degraded, sau đó bật lại
heroku ps:scale web=0 -a n22dccn070-cloudride-payment
curl.exe -i https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health
heroku ps:scale web=1 -a n22dccn070-cloudride-payment

# Xem log live lúc đặt xe trên trình duyệt
heroku logs --tail -a n22dccn070-cloudride-gateway
```

### Bước 3.5. Tắt toàn bộ 5 dyno ngay sau khi test (tránh phát sinh cước) & bật lại khi bảo vệ

**Tắt cả 5 app ngay sau khi test xong:**

```powershell
$apps = "n22dccn070-cloudride-user","n22dccn070-cloudride-driver","n22dccn070-cloudride-payment","n22dccn070-cloudride-ride","n22dccn070-cloudride-gateway"
foreach ($a in $apps) { heroku ps:scale web=0 -a $a }
foreach ($a in $apps) { heroku ps -a $a }
```

**Bật lại trước giờ báo cáo 10–15 phút:**

```powershell
$apps = "n22dccn070-cloudride-user","n22dccn070-cloudride-driver","n22dccn070-cloudride-payment","n22dccn070-cloudride-ride","n22dccn070-cloudride-gateway"
foreach ($a in $apps) { heroku ps:scale web=1 -a $a }
curl.exe https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health
```

---

## 4. Nội dung lý thuyết & phân tích đưa vào Báo cáo Word (Phần 3)

### 4.1. So sánh mô hình dịch vụ & công nghệ ảo hóa
- **IaaS vs PaaS:** Với mô hình **IaaS** (như Azure VM ở Lab 4), nhóm phải tự cài hệ điều hành, Node.js, cấu hình tường lửa, reverse proxy và giữ tiến trình chạy nền. Với mô hình **PaaS** (như Heroku ở Lab 7, 11), nhà cung cấp quản lý sẵn hạ tầng, hệ điều hành, buildpack, định tuyến HTTPS và biến môi trường (`PORT`, `config:set`), nhóm chỉ tập trung vào mã nguồn và cấu hình kết nối giữa các service.
- **Container vs Máy ảo (VM):** Máy ảo mô phỏng cả phần cứng và chạy riêng một hệ điều hành khách (Guest OS) nên tốn RAM/CPU và khởi động chậm. Container (Docker) dùng chung nhân (kernel) của hệ điều hành máy chủ, đóng gói gọn mã nguồn và thư viện (`node:22-alpine`), khởi động tính bằng giây và đảm bảo chạy đồng nhất giữa máy lập trình với môi trường triển khai.
- **Phân giải dịch vụ (Service Discovery):** Trong **Docker Compose**, 4 microservice chỉ giao tiếp qua DNS nội bộ (`http://user:3001`, `http://payment:3003`), chỉ duy nhất `gateway` mở cổng `3000`. Khi đưa lên **PaaS công khai** (5 app Heroku riêng), mỗi app có tên miền `https://*.herokuapp.com` độc lập và liên lạc với nhau qua biến môi trường (`USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`).
- **Database per service:** Mỗi microservice sở hữu dữ liệu riêng (`cloudride_user`, `cloudride_driver`, `cloudride_payment`, `cloudride_ride` trên 4 database Neon PostgreSQL khi chạy Cloud, hoặc 4 Docker volume tách biệt khi chạy local), không dùng chung bảng hay khóa ngoại xuyên service.

### 4.2. An toàn, thách thức Cloud & giới hạn bản demo
- **Bảo vệ dịch vụ nội bộ trên PaaS:** Do Heroku gán URL công khai cho từng app, `Payment Service` có nguy cơ bị gọi thẳng từ bên ngoài. Hệ thống khắc phục bước đầu bằng khóa chia sẻ `INTERNAL_TOKEN` qua header `x-internal-token` (trả `403` nếu gọi trực tiếp thiếu khóa); ở môi trường sản xuất thực tế cần đặt các service nội bộ trong **Private Space / VPC** và chỉ mở Gateway ra Internet.
- **Tính bền vững dữ liệu (Ephemeral Filesystem):** Hệ thống tệp của dyno trên PaaS bị xóa mỗi lần restart/deploy lại. Việc tách lưu trữ sang **Neon PostgreSQL** thông qua `DATABASE_URL` đảm bảo dữ liệu người dùng và chuyến đi vẫn còn nguyên ngay cả khi tắt dyno (`web=0`) rồi bật lại (`web=1`).
- **Xác thực người dùng & khả năng mở rộng:** Bản demo hiện chưa có đăng nhập/JWT để người dùng mới đặt xe nhanh khi thuyết trình; môi trường thực tế cần bổ sung xác thực tại Gateway, rate-limit và hàng đợi thông điệp bất đồng bộ.
- **Phạm vi dữ liệu mô phỏng:** Vị trí tài xế là dữ liệu mẫu tĩnh, quãng đường là ước tính (`1,25 × đường chim bay`, tối thiểu `0,5 km`) và thanh toán trực tuyến là giả lập (không phát sinh giao dịch tiền thật).

### 4.3. Bảng tổng hợp bằng chứng nghiệm thu (điền link & ảnh sau khi chạy)

| Hạng mục kiểm chứng | URL / Lệnh đã chạy | Kết quả mong đợi | Bằng chứng (ảnh / log) |
|---|---|---|---|
| Docker Compose clone sạch | `docker compose up --build -d` & `docker compose ps` | 5/5 container `healthy`, chỉ `gateway` mở `:3000` | *(chèn ảnh)* |
| Docker cô lập lỗi `payment` | `docker compose stop payment` + đặt xe | `/api/health` trả `503 degraded`, đặt xe báo lỗi rõ | *(chèn ảnh)* |
| Docker bền vững dữ liệu | `docker compose down` → `up -d` → `GET /api/rides` | Dữ liệu chuyến đi trước đó vẫn còn | *(chèn ảnh)* |
| Cloud Heroku + Neon | `GET https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health` | `200 OK`, `4/4 ok`, `storage: "postgres"` | *(chèn ảnh + URL)* |
| Chặn gọi thẳng `payment` | `POST https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com/payments` | `403 Truy cập bị từ chối` | *(chèn ảnh)* |
| Đặt xe `cash` & `demo` trên Cloud | Mở web Heroku trên máy tính & điện thoại | Đặt thành công cả 2 phương thức, log ở `heroku logs --tail` | *(chèn ảnh)* |
| CI GitHub Actions | Push / PR vào `main` trên GitHub | Job `test` (11/11) và `docker-build` xanh | *(chèn ảnh)* |
| Kubernetes (`k8s/`) | `kubectl apply -f k8s/` & `kubectl get pods / svc` | 5 Pod `Running`, NodePort `:30080` chạy đặt xe bình thường | *(chèn ảnh)* |
| Kubernetes Self-healing | `kubectl delete pod -l app=payment` | Deployment tự tạo lại Pod `payment` mới ở trạng thái `Running` | *(chèn ảnh)* |

---

## 5. Triển khai & Demo Self-healing trên Kubernetes (`k8s/`, Lab 5–6)

### 5.1. Ý nghĩa 4 đối tượng Kubernetes sử dụng (nội dung giải thích khi vấn đáp)
- **ConfigMap (`cloudride-config` trong [k8s/01-configmap.yaml](../k8s/01-configmap.yaml)):** Tách cấu hình `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`, `DATA_DIR` ra khỏi Docker image; khi đổi cấu hình không cần build lại image.
- **Deployment (`user`, `driver`, `payment`, `ride`, `gateway`):** Duy trì số lượng Pod mong muốn (`replicas: 1`, trạng thái mong muốn *desired state*). Khi một Pod gặp sự cố hoặc bị xóa, Deployment tự động tạo Pod mới thay thế (**self-healing**) và kiểm tra sức khỏe qua `readinessProbe` / `livenessProbe` tại `/health`.
- **Service `ClusterIP` (`user-service`, `driver-service`, `payment-service`, `ride-service`):** Mở cổng nội bộ trong cluster thông qua `selector: app=...`, giữ kín các microservice backend (đặc biệt là `payment-service`).
- **Service `NodePort` (`gateway-service`):** Chỉ công khai duy nhất API Gateway ra ngoài qua cổng `30080` (`http://localhost:30080`).

### 5.2. Các bước chạy & chụp bằng chứng trên Docker Desktop Kubernetes

1. Mở **Docker Desktop** → chọn mục **Kubernetes** ở thanh trái → tích **Enable Kubernetes** → bấm **Apply & Restart** (đợi đèn Kubernetes chuyển xanh).
2. Build image cục bộ và triển khai toàn bộ manifest:
   ```powershell
   docker build -t cloudride:local .
   kubectl apply -f k8s/
   kubectl get pods -o wide
   kubectl get svc
   kubectl describe configmap cloudride-config
   ```
3. Kiểm tra hệ thống qua NodePort `:30080`:
   ```powershell
   curl.exe http://localhost:30080/api/health
   ```
   *(Hoặc mở `http://localhost:30080` trên trình duyệt và chụp màn hình.)*
4. **Demo Self-healing (Lab 5):** Xóa thử Pod `payment` và xem Kubernetes tự động dựng lại Pod mới thay thế:
   ```powershell
   kubectl delete pod -l app=payment
   kubectl get pods
   ```
5. Dọn dẹp sau khi chụp ảnh xong:
   ```powershell
   kubectl delete -f k8s/
   ```
