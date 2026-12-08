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
  GW -->|"USER_URL + x-internal-token"| US["Heroku: n22dccn070-cloudride-user"]
  GW -->|"DRIVER_URL + x-internal-token"| DS["Heroku: n22dccn070-cloudride-driver"]
  GW -->|"RIDE_URL + x-internal-token"| RS["Heroku: n22dccn070-cloudride-ride"]
  RS -->|"USER_URL + x-internal-token"| US
  RS -->|"DRIVER_URL + x-internal-token"| DS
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
   # Dùng userId hoặc rideId của chuyến vừa đặt ở bước 1
   curl.exe "http://localhost:3000/api/rides?userId=<USER_ID>"
   ```
   *(Phải thấy lại chuyến đã đặt trước khi `down`; nếu gọi `/api/rides` thiếu `userId` sẽ trả `400` để bảo vệ quyền riêng tư tọa độ người dùng.)*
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

# Tạo token ngẫu nhiên (KHÔNG commit token thật lên GitHub/báo cáo)
$token = node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

# 1. Cấu hình biến môi trường cho 3 service nền (user, driver, payment)
heroku config:set SERVICE=user DATABASE_URL="<NEON_USER_DB_URL>" INTERNAL_TOKEN="$token" -a n22dccn070-cloudride-user
heroku config:set SERVICE=driver DATABASE_URL="<NEON_DRIVER_DB_URL>" INTERNAL_TOKEN="$token" -a n22dccn070-cloudride-driver
heroku config:set SERVICE=payment DATABASE_URL="<NEON_PAYMENT_DB_URL>" INTERNAL_TOKEN="$token" -a n22dccn070-cloudride-payment

# 2. Cấu hình cho ride (trỏ tới 3 service trên, không có dấu / cuối)
heroku config:set SERVICE=ride DATABASE_URL="<NEON_RIDE_DB_URL>" INTERNAL_TOKEN="$token" USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" -a n22dccn070-cloudride-ride

# 3. Cấu hình cho gateway (trỏ tới cả 4 service và mang cùng INTERNAL_TOKEN)
heroku config:set SERVICE=gateway INTERNAL_TOKEN="$token" USER_URL="https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com" DRIVER_URL="https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com" PAYMENT_URL="https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com" RIDE_URL="https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com" -a n22dccn070-cloudride-gateway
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

# Chứng minh cả 4 service nội bộ bị chặn truy cập trực tiếp (403 vì thiếu INTERNAL_TOKEN)
curl.exe -i https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com/drivers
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
- **Container vs Máy ảo (VM) & Đóng gói bảo mật:** Máy ảo mô phỏng cả phần cứng và chạy riêng một hệ điều hành khách (Guest OS) nên tốn RAM/CPU và khởi động chậm. Container (Docker) dùng chung nhân (kernel) của hệ điều hành máy chủ, đóng gói gọn mã nguồn và thư viện (`node:22-alpine`), khởi động tính bằng giây. Image của dự án chạy dưới tài khoản không đặc quyền **`USER node`** (tránh chạy `root` trong container) và tái sử dụng cùng một base image cho cả 5 service để đơn giản hóa quy trình build/triển khai (đánh đổi nhẹ về kích thước so với tách 5 image riêng).
- **Phân giải dịch vụ (Service Discovery):** Trong **Docker Compose** và **Kubernetes**, 4 microservice chỉ giao tiếp qua DNS nội bộ (`http://user:3001` hoặc `http://user-service:3001`), chỉ duy nhất `gateway` mở cổng ra ngoài. Khi đưa lên **PaaS công khai** (5 app Heroku riêng), mỗi app có tên miền `https://*.herokuapp.com` độc lập và liên lạc với nhau qua biến môi trường (`USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`).
- **Database per service:** Mỗi microservice sở hữu dữ liệu riêng (`cloudride_user`, `cloudride_driver`, `cloudride_payment`, `cloudride_ride` trên 4 database Neon PostgreSQL khi chạy Cloud, 4 Docker volume khi chạy Compose, hoặc 4 PersistentVolumeClaim `user-pvc`, `driver-pvc`, `payment-pvc`, `ride-pvc` trên Kubernetes), không dùng chung bảng hay khóa ngoại xuyên service.
- **CI/CD với GitHub Actions:** Workflow `.github/workflows/ci.yml` chạy **CI** (`node --check`, `npm test` 11/11, `docker build`) trên mỗi Pull Request vào `main`, và chạy **CD** tự động đăng nhập và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`) khi merge/push vào nhánh `main`.

### 4.2. An toàn, thách thức Cloud & giới hạn bản demo
- **Bảo vệ toàn bộ dịch vụ nội bộ trên PaaS:** Vì Heroku cấp URL công khai cho cả `user`, `driver`, `payment` và `ride`, nếu chỉ chặn mỗi `payment` thì người ngoài vẫn có thể gọi thẳng vào `ride` hoặc `user`. Hệ thống đã áp dụng khóa chia sẻ `INTERNAL_TOKEN` (header `x-internal-token`) từ Gateway tới **tất cả 4 service** (mọi request trực tiếp không qua Gateway đều trả `403`, chỉ trừ `/health`). Trong môi trường sản xuất thực tế cần kết hợp thêm **Private Space / VPC** và mTLS.
- **Bảo mật kết nối SSL tới cơ sở dữ liệu:** Kết nối PostgreSQL tới Neon sử dụng TLS và bật xác minh chứng chỉ mặc định (`rejectUnauthorized: true` trong `storage.js`) để chống tấn công trung gian (MITM).
- **Quyền riêng tư dữ liệu chuyến đi:** API `GET /api/rides` bắt buộc truyền tham số `?userId=<id>` (thiếu sẽ trả `400`), tránh trả về toàn bộ tọa độ điểm đón/đến của mọi người dùng khác.
- **Tính bền vững dữ liệu (Ephemeral Filesystem):** Hệ thống tệp của dyno trên PaaS bị xóa mỗi lần restart/deploy lại. Việc tách lưu trữ sang **Neon PostgreSQL** thông qua `DATABASE_URL` đảm bảo dữ liệu người dùng và chuyến đi vẫn còn nguyên ngay cả khi tắt dyno (`web=0`) rồi bật lại (`web=1`). Trên Kubernetes, dữ liệu dùng **PersistentVolumeClaim (`ReadWriteOnce`)** thay cho `emptyDir` nên khi Pod chết và self-healing, dữ liệu vẫn được giữ nguyên.
- **Xác thực người dùng & phạm vi mô phỏng:** Bản demo hiện chưa có đăng nhập/JWT để người dùng mới đặt xe nhanh khi thuyết trình; môi trường thực tế cần bổ sung xác thực tại Gateway và rate-limit. Vị trí tài xế là dữ liệu mẫu tĩnh, quãng đường là ước tính (`1,25 × đường chim bay`, tối thiểu `0,5 km`) và thanh toán trực tuyến là giả lập.

### 4.3. Bảng tổng hợp bằng chứng nghiệm thu (điền link & ảnh sau khi chạy)

| Hạng mục kiểm chứng | URL / Lệnh đã chạy | Kết quả mong đợi | Bằng chứng (ảnh / log) |
|---|---|---|---|
| Docker Compose clone sạch | `docker compose up --build -d` & `docker compose ps` | 5/5 container `healthy`, chỉ `gateway` mở `:3000` | *(chèn ảnh)* |
| Docker cô lập lỗi `payment` | `docker compose stop payment` + đặt xe | `/api/health` trả `503 degraded`, đặt xe báo lỗi rõ | *(chèn ảnh)* |
| Docker bền vững dữ liệu | `docker compose down` → `up -d` → `GET /api/rides?userId=<USER_ID>` | Dữ liệu chuyến đi của user trước đó vẫn còn | *(chèn ảnh)* |
| Cloud Heroku + Neon | `GET https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com/api/health` | `200 OK`, `4/4 ok`, `storage: "postgres"` | *(chèn ảnh + URL)* |
| Chặn gọi thẳng service nội bộ | Gọi trực tiếp `driver` / `payment` / `ride` / `user` thiếu token | Trả `403 Truy cập bị từ chối` | *(chèn ảnh)* |
| Đặt xe `cash` & `demo` trên Cloud | Mở web Heroku trên máy tính & điện thoại | Đặt thành công cả 2 phương thức, log ở `heroku logs --tail` | *(chèn ảnh)* |
| CI/CD GitHub Actions | PR vào `main` / Push merge vào `main` | PR chạy `test` + `docker-build`; merge vào `main` đẩy image lên `ghcr.io` | *(chèn ảnh)* |
| Kubernetes (`k8s/`) | `kubectl apply -f k8s/` & `kubectl get pods,pvc,svc` | 5 Pod `Running`, 4 PVC `Bound`, `4/4 ok` | *(chèn ảnh)* |
| Kubernetes Self-healing + PVC | Tạo user → `kubectl delete pod -l app=user` → tra lại user | Pod `user` tự tạo lại `Running` và dữ liệu user vẫn còn | *(chèn ảnh)* |

---

## 5. Triển khai & Demo Self-healing trên Kubernetes (`k8s/`, Lab 5–6)

### 5.1. Ý nghĩa 4 đối tượng Kubernetes sử dụng (nội dung giải thích khi vấn đáp)
- **ConfigMap (`cloudride-config` trong [k8s/01-configmap.yaml](../k8s/01-configmap.yaml)):** Tách cấu hình `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`, `DATA_DIR` ra khỏi Docker image; khi đổi cấu hình không cần build lại image.
- **PersistentVolumeClaim (`user-pvc`, `driver-pvc`, `payment-pvc`, `ride-pvc`):** Cấp lưu trữ bền vững `ReadWriteOnce` gắn vào `/data` cho từng microservice, giúp giữ nguyên dữ liệu khi Pod khởi động lại hoặc self-healing (thay cho `emptyDir`).
- **Deployment (`user`, `driver`, `payment`, `ride`, `gateway`):** Chạy với `securityContext` không đặc quyền (`runAsNonRoot: true`, `runAsUser: 1000`, `fsGroup: 1000`), duy trì `replicas: 1` (*desired state*), tự tạo lại Pod khi gặp sự cố (**self-healing**) và kiểm tra sức khỏe qua `readinessProbe` / `livenessProbe` tại `/health`.
- **Service `ClusterIP` (`user-service`, `driver-service`, `payment-service`, `ride-service`):** Mở cổng nội bộ trong cluster thông qua `selector: app=...`, giữ kín các microservice backend.
- **Service `NodePort` (`gateway-service`):** Chỉ công khai duy nhất API Gateway ra ngoài qua cổng `30080` (`http://localhost:30080`).

### 5.2. Các bước chạy & chụp bằng chứng trên Docker Desktop Kubernetes

1. Mở **Docker Desktop** → chọn mục **Kubernetes** ở thanh trái → tích **Enable Kubernetes** → bấm **Apply & Restart** (đợi đèn Kubernetes chuyển xanh).
2. Build image cục bộ và triển khai toàn bộ manifest:
   ```powershell
   docker build -t cloudride:local .
   kubectl apply -f k8s/
   kubectl get pods,pvc -o wide
   kubectl get svc
   kubectl describe configmap cloudride-config
   ```
3. Kiểm tra hệ thống trong cluster (hoặc mở qua `kubectl port-forward svc/gateway-service 30080:3000` ở `http://localhost:30080`):
   ```powershell
   kubectl exec deploy/gateway -- node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(console.log)"
   ```
4. **Demo Self-healing vẫn giữ dữ liệu nhờ PVC (Lab 5):** Tạo một user qua Gateway, xóa Pod `user`, đợi Pod mới `1/1 Running` rồi kiểm tra lại user đó vẫn còn:
   ```powershell
   kubectl exec deploy/gateway -- node -e "fetch('http://127.0.0.1:3000/api/users',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'K8s PVC Test'})}).then(r=>r.text()).then(console.log)"
   kubectl delete pod -l app=user
   kubectl get pods
   # Sau khi pod user mới Running, kiểm tra lại user theo <USER_ID> vừa in ra:
   kubectl exec deploy/gateway -- node -e "fetch('http://127.0.0.1:3000/api/users/<USER_ID>').then(r=>r.text()).then(console.log)"
   ```
5. Dọn dẹp sau khi chụp ảnh xong:
   ```powershell
   kubectl delete -f k8s/
   ```
