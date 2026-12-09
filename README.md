# CloudRide — Đồ án Điện toán đám mây (Nhóm 8)

Ứng dụng web đặt xe minh họa kiến trúc **Microservices** viết bằng Node.js thuần. Người dùng nhập tên/địa chỉ để chọn điểm đón và điểm đến từ gợi ý Photon/OpenStreetMap hoặc ghim trên bản đồ Leaflet, xem giá ước tính từ máy chủ, đặt xe, theo dõi tài xế và chọn thanh toán tiền mặt hoặc thanh toán trực tuyến **giả lập**. Hệ thống không phát sinh giao dịch tiền thật.

## Kiến trúc hệ thống

```mermaid
flowchart LR
  Browser["Trình duyệt"] --> Gateway["API Gateway (:3000)"]
  Gateway --> User["User Service (:3001)"]
  Gateway --> Ride["Ride Service (:3004)"]
  Gateway --> Driver["Driver Service (:3002)"]
  Ride --> User
  Ride --> Driver
  Ride --> Payment["Payment Service (:3003, ẩn)"]
  User --> UD[("User data")]
  Ride --> RD[("Ride data")]
  Driver --> DD[("Driver data")]
  Payment --> PD[("Payment data")]
```

Mỗi dịch vụ là một tiến trình HTTP độc lập (`user`, `driver`, `payment`, `ride`) kèm kho lưu trữ riêng (`storage.js`). Gateway (`gateway.js`) là cổng truy cập duy nhất cho trình duyệt và không mở trực tiếp tuyến `/api/payments` (`404`).

- **Bảo mật nội bộ và xác thực người dùng:**
  - Giao tiếp giữa Gateway và 4 microservice nội bộ được bảo vệ bằng khóa `INTERNAL_TOKEN` qua header `x-internal-token` (chặn truy cập trực tiếp với `403`, trừ `/health`), đồng thời Gateway đính kèm header `x-via-gateway`.
  - Hỗ trợ đăng nhập và phân quyền **3 vai trò (`customer`, `driver`, `admin`)** bằng Bearer Token ký HMAC-SHA256 (`AUTH_SECRET`, tách riêng với `INTERNAL_TOKEN`); mật khẩu được băm bằng `scryptSync` kèm muối ngẫu nhiên (`salt`).
  - Tab **Quản trị** trên giao diện được ẩn mặc định và chỉ hiển thị khi đăng nhập bằng tài khoản `role === 'admin'` (khi đăng xuất sẽ tự động ẩn đi và quay về tab **Đặt xe**). Việc xác thực thực hiện qua biểu mẫu **Đăng nhập / Đăng ký** bằng số điện thoại hoặc tên tài khoản và mật khẩu.
  - Chống truy cập chéo (IDOR) cho hồ sơ người dùng và lịch sử chuyến đi; ẩn số điện thoại khi tra cứu `GET /api/users/:id` chưa xác thực và trả `401` khi gọi `GET /api/rides?userId=...` cho tài khoản đã đăng ký mà không có token.
- **Lưu trữ kép an toàn (`storage.js`):**
  - Cục bộ và Docker Compose: lưu tệp `data/<service>.json` với cơ chế ghi an toàn nguyên tử (ghi tệp `.tmp` rồi `renameSync`).
  - Cloud PaaS (Heroku + Neon PostgreSQL): khi có `DATABASE_URL`, tự động lưu vào 4 cơ sở dữ liệu PostgreSQL tách biệt (`user_db`, `driver_db`, `payment_db`, `ride_db`) qua TLS/SSL (`rejectUnauthorized: true`), tạo sẵn 4 `UNIQUE INDEX` (chống trùng SĐT, username, biển số xe và chống tạo 2 thanh toán cho cùng một chuyến) và khóa an toàn `REQUIRE_POSTGRES=1` / `DYNO` ngăn việc rơi nhầm về JSON cục bộ nếu thiếu `DATABASE_URL`.

## Chạy trên máy cá nhân

Cài Node.js 18 trở lên (khuyến nghị Node.js 22), mở terminal trong thư mục dự án và chạy:

```powershell
npm install
npm start
```

Truy cập `http://localhost:3000`. Cần kết nối Internet để tải thư viện bản đồ Leaflet, lớp bản đồ OpenStreetMap và dịch vụ gợi ý địa điểm Photon. Dữ liệu cục bộ lưu trong thư mục `data/`.

Để chạy toàn bộ bộ kiểm thử tự động:

```powershell
npm test
```

## Chạy bằng Docker Compose

Cài và khởi động Docker Desktop, sau đó chạy:

```powershell
docker compose up --build -d
docker compose ps
```

Truy cập `http://localhost:3000`.

- `Dockerfile` sử dụng base image `node:22-alpine`, cài đặt phụ thuộc bằng `npm ci --omit=dev` và chạy dưới tài khoản không đặc quyền `USER node` (non-root).
- `docker-compose.yml` khởi tạo 5 container độc lập kèm `restart: unless-stopped`, `healthcheck`, `depends_on: condition: service_healthy`, mạng nội bộ Docker và 4 named volume (`user_data`, `driver_data`, `payment_data`, `ride_data`) gắn vào `/data`.
- Lệnh `docker compose down` dừng các container nhưng vẫn giữ nguyên 4 volume dữ liệu.

## Triển khai 5 microservice lên Heroku + Neon PostgreSQL

- **URL demo (Gateway):** `https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com` *(Lưu ý: để tiết kiệm hạn mức dyno sinh viên ngoài giờ chấm/bảo vệ, cả 5 app được đưa về `web=0` — trả `HTTP 503` khi ngủ — và sẽ bật `web=1` trước buổi bảo vệ **14/12**).*

Dự án tách thành 5 app Heroku độc lập qua `Procfile` (`web: node boot.js`) và biến môi trường `SERVICE` (`user`, `driver`, `payment`, `ride`, `gateway`):

- `DATABASE_URL`: mỗi dịch vụ dùng một chuỗi kết nối **Neon PostgreSQL** riêng (`user_db`, `driver_db`, `payment_db`, `ride_db`) theo nguyên tắc *Database per service*.
- `INTERNAL_TOKEN`: đặt giống nhau trên cả 5 app để khóa mọi truy cập trực tiếp từ ngoài vào 4 dịch vụ nội bộ (`403`).
- `AUTH_SECRET`: khóa ký và xác thực Bearer Token người dùng trên các dịch vụ.
- `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`: URL HTTPS của từng app (không có dấu `/` ở cuối).
- `ADMIN_USERNAME` / `ADMIN_PASSWORD`: cấu hình tài khoản quản trị mặc định (mặc định `admin` / `admin`, lưu dạng hash `scryptSync` trong DB).
- `REQUIRE_POSTGRES=1` (tự động kích hoạt khi phát hiện môi trường Heroku `DYNO`): ngăn dịch vụ khởi động bằng JSON tạm nếu thiếu `DATABASE_URL`.

## Tích hợp liên tục và đóng gói (CI/CD — GitHub Actions)

Workflow `.github/workflows/ci.yml` sử dụng Node.js 22 và tự động thực thi:
- **Job `test`** (trên Push vào `main` và Pull Request vào `main`): `npm ci`, kiểm tra cú pháp `node --check` cho toàn bộ mã nguồn và 6 tệp test, sau đó chạy `npm test` (`121/121` ca đạt).
- **Job `docker-build`** (trên Pull Request vào `main`): kiểm chứng đóng gói Docker image bằng `docker build`.
- **Job `publish-image`** (khi hợp nhất/push vào nhánh `main`): tự động đăng nhập và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`).

## Tài khoản mẫu (tự khởi tạo khi chạy lần đầu)

| Vai trò | Số điện thoại / Tài khoản | Mật khẩu | Ghi chú |
|---|---|---|---|
| Quản trị (`admin`) | `admin` (hoặc `0909000000`) | `admin` (hoặc `admin123`) | Duyệt, từ chối, mở khóa hoặc khóa tài xế; tab **Quản trị** chỉ hiện sau khi đăng nhập Admin |
| Khách hàng (`customer`) | `0901000001` | `123456` | Đặt xe, hủy chuyến và xem tab **Lịch sử và Giao dịch** |
| Tài xế (`d1`) | `0902000001` | `123456` | Đã duyệt (`approved`) |
| Tài xế (`d2`) | `0902000002` | `123456` | Đã duyệt (`approved`) |

## API chính qua Gateway

| Phương thức | Đường dẫn | Mục đích |
|---|---|---|
| `GET` | `/health`, `/api/health` | Kiểm tra Gateway và tổng hợp trạng thái 4 microservice kèm chế độ lưu trữ (`json` \| `postgres`) |
| `GET` | `/api/config` | Lấy cấu hình hiển thị công khai từ Gateway |
| `POST` | `/api/auth/register`, `/api/auth/login` | Đăng ký Khách hàng hoặc Tài xế (`pending`); đăng nhập bằng SĐT hoặc `username` (`admin`) |
| `GET` | `/api/auth/me` | Lấy hồ sơ người dùng (và hồ sơ tài xế nếu có) từ Bearer Token |
| `POST` | `/api/users` | Tạo hồ sơ khách nhanh phục vụ đặt xe khi chưa đăng nhập |
| `GET` | `/api/users/:id` | Tra cứu thông tin người dùng (kiểm tra chính chủ nếu có token; ẩn SĐT nếu không token) |
| `GET` | `/api/places`, `/api/places/reverse` | Gợi ý địa điểm Việt Nam và tra địa chỉ từ tọa độ qua Photon/OSM |
| `GET` | `/api/drivers`, `/api/drivers/:id` | Danh sách tài xế `approved` (Admin thêm `?includeAll=1` để xem cả `pending`, `rejected`, `locked`) |
| `PATCH` | `/api/drivers/:id/status` | Admin duyệt (`approved`), từ chối (`rejected`) hoặc khóa (`locked`, chặn `409` nếu đang chạy chuyến `in_progress`) |
| `POST` | `/api/drivers/:id/resubmit` | Tài xế bị từ chối (`rejected`) cập nhật lại phương tiện/biển số và nộp lại hồ sơ |
| `PATCH` | `/api/drivers/:id/location` | Tài xế đã duyệt cập nhật tọa độ mô phỏng |
| `POST` | `/api/quote` | Tính quãng đường và báo giá phía máy chủ từ `pickup`, `destination` |
| `POST` | `/api/rides` | Đặt xe (`cash` hoặc `demo`), luôn tính giá và gán tài xế ở máy chủ (ưu tiên tài xế rảnh, cấm tự đặt chuyến của mình) |
| `GET` | `/api/rides`, `/api/rides/:id` | Xem danh sách/chi tiết chuyến đi kèm chống IDOR |
| `PATCH` | `/api/rides/:id/status` | Chuyển vòng đời chuyến (`driver_assigned` → `in_progress` → `completed` / `cancelled`); hoàn thành `cash` chốt `paid`, hủy `demo` chuyển `refunded` |

## Kiểm thử tự động và kiểm chứng giao diện

- **Kiểm thử tự động (`npm test`):** Đạt **121 / 121 ca** (`0` thất bại, `5` suites thuộc `6` tệp kiểm thử):
  - `test/frontend-quote.test.js`: 82 ca (quản lý báo giá, gợi ý địa điểm, khôi phục chuyến, chống lỗi khi thiếu thư viện bản đồ).
  - `test/places.test.js`: 19 ca (tìm kiếm Photon, cache, giới hạn tần suất, tra ngược mở rộng).
  - `test/integration.test.js`: 11 ca / 3 suites (luồng đặt xe, lưu trữ bền vững khi khởi động lại, cô lập lỗi 503, `boot.js`, `INTERNAL_TOKEN` 403).
  - `test/hardening.test.js`: 5 ca / 1 suite (chống IDOR, từ chối/nộp lại hồ sơ tài xế, cấm khóa tài xế đang chạy chuyến, cấm tự nhận chuyến/nhảy cóc/chạy 2 chuyến, hoàn tiền `refunded`, `REQUIRE_POSTGRES=1`, kiểm tra đăng nhập `admin`/`admin`, ẩn tab Quản trị mặc định và giao diện tiếng Việt thống nhất).
  - `test/lifecycle-auth.test.js`: 3 ca / 1 suite (RBAC, duyệt/khóa tài xế, vòng đời chuyến tiền mặt `paid` và hủy chuyến).
  - `test/gateway-places.test.js`: 1 ca (Gateway tích hợp `/api/places` và `/api/places/reverse`).
- **Kiểm tra thực tế trên trình duyệt Chrome:**
  - Kiểm chứng đầy đủ trên Desktop (`1280×800`) và Mobile (`390×844`) với **0 Console errors / 0 Page Errors**: xác nhận tab Quản trị ẩn mặc định khi chưa đăng nhập, đăng nhập/đăng xuất `admin`/`admin`, đặt xe khách hàng (tính giá `4,19 km` / `42.000 ₫`, hiển thị tab **Lịch sử và Giao dịch** đúng giờ Việt Nam), và bố cục Mobile 390px không tràn ngang.

## Phạm vi và Hướng phát triển

- **Phạm vi mô phỏng của đồ án:** Dữ liệu vị trí tài xế là **tọa độ mô phỏng** (chưa tích hợp định vị GPS thời gian thực từ ứng dụng thiết bị tài xế), quãng đường là ước tính hình học (`1,25 × Haversine`, tối thiểu `0,5 km`) và phương thức thanh toán trực tuyến (`demo`) cùng hoàn tiền (`refunded`) là **giả lập** (không kết nối cổng thanh toán hay giao dịch tiền thật).
- **Hướng phát triển tiếp theo:** Tích hợp kết nối thời gian thực (WebSocket) cho cập nhật vị trí GPS tài xế và trạng thái chuyến, kết nối bộ định tuyến giao thông thực tế (OSRM/Valhalla), tích hợp cổng thanh toán thực kèm khóa chống trùng lặp (`idempotency key`) và đối soát giao dịch, cùng cơ chế kiểm thử chịu tải hiệu năng cao.

## Tài liệu chi tiết trong thư mục `docs/`

- [Hướng dẫn sử dụng giao diện (Phần 1)](docs/frontend-guide.md)
- [Bảng API & sơ đồ trình tự đặt xe (Phần 2)](docs/backend-api.md)
- [Hướng dẫn triển khai Docker, Heroku + Neon & báo cáo (Phần 3)](docs/deploy-report.md)
- [Hướng dẫn đọc code CloudRide cho người mới](docs/HUONG_DAN_DOC_CODE.md)
