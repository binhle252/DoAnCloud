# CloudRide — Đồ án Điện toán đám mây (Nhóm 8)

Ứng dụng web đặt xe minh họa kiến trúc **Microservices** viết bằng Node.js thuần. Người dùng tìm địa chỉ cụ thể qua Photon/OpenStreetMap (đã lọc bỏ địa danh hành chính rộng) hoặc kéo ghim trên bản đồ Leaflet, xem tuyến đường thực tế và giá cước từ OSRM ở máy chủ, đăng nhập bắt buộc khi xác nhận đặt xe, theo dõi xe mô phỏng di chuyển theo thời gian thực và chọn thanh toán tiền mặt hoặc ví trực tuyến **giả lập**. Hệ thống không phát sinh giao dịch tiền thật.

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

Mỗi dịch vụ là một tiến trình HTTP độc lập (`user`, `driver`, `payment`, `ride` trong `service.js` + thư mục `services/`) kèm kho lưu trữ riêng (`storage.js`). Gateway (`gateway.js`) là cổng truy cập duy nhất cho trình duyệt, gắn `x-request-id` xuyên suốt các lời gọi liên dịch vụ, tính tuyến đường thực tế qua `routing.js` (OSRM kèm fallback hình học) và không mở trực tiếp tuyến `/api/payments` (`404`).

- **Bảo mật nội bộ, xác thực và chống IDOR:**
  - Giao tiếp giữa Gateway và 4 microservice nội bộ được bảo vệ bằng khóa `INTERNAL_TOKEN` qua header `x-internal-token` (chặn truy cập trực tiếp với `403`, trừ `/health`), đồng thời Gateway đính kèm header `x-via-gateway`. **Khóa này bắt buộc:** nếu thiếu biến môi trường, mỗi hệ thống tự sinh token ngẫu nhiên cho phiên chạy (`npm start` tự sinh dùng chung cho cả 5 tiến trình) — hệ thống không bao giờ chạy ở chế độ "không khóa".
  - Xác thực và phân quyền **3 vai trò (`customer`, `driver`, `admin`)** bằng Bearer Token ký HMAC-SHA256 (`AUTH_SECRET` tách riêng với `INTERNAL_TOKEN`, cũng tự sinh ngẫu nhiên khi thiếu biến môi trường); mật khẩu được băm bằng `scrypt` kèm muối ngẫu nhiên (`salt`), xác minh bất đồng bộ (không chặn event loop).
  - **Rate limiting trong bộ nhớ:** đăng nhập bị giới hạn `LOGIN_RATE_LIMIT_MAX=20` lần/phút theo cả tài khoản lẫn IP; khách vãng lai `GUEST_RATE_LIMIT_MAX=5` lần/phút/IP; chuyển tiếp Photon/OSRM tại Gateway giới hạn `RELAY_RATE_LIMIT_MAX=60` lần/phút/IP (`429` khi vượt). Đăng nhập không tồn tại vẫn chạy băm scrypt với hash giả để chống dò SĐT bằng thời gian phản hồi.
  - **Riêng tư dữ liệu tài xế:** qua Gateway, người chưa đăng nhập (hoặc khách hàng không liên quan) chỉ nhận hồ sơ tài xế ở dạng công khai — đã ẩn tọa độ GPS, biển số xe và mốc thời gian định vị. Tài xế chỉ xem vị trí của chính mình, Admin xem được tất cả.
  - **Giới hạn 1 chuyến đang mở / khách hàng** (`SINGLE_ACTIVE_RIDE=1` mặc định, tắt bằng `SINGLE_ACTIVE_RIDE=0`).
  - Hỗ trợ chuẩn số điện thoại di động Việt Nam **10 chữ số** (đầu `03/05/07/08/09`, tự chuẩn hóa `+84` / `84`).
  - **Bắt buộc đăng nhập ngay từ đầu (Login Gate):** Khi mở ứng dụng ở trạng thái chưa đăng nhập, giao diện chỉ hiển thị màn hình **Đăng nhập / Đăng ký** (ẩn toàn bộ tab, form đặt xe và bản đồ phía sau). Sau khi đăng nhập đúng vai trò mới mở không gian làm việc tương ứng (`Đặt xe` cho Khách, `Tài xế`, `Quản trị và Hệ thống`); đăng xuất lập tức quay lại màn hình Đăng nhập. Phía máy chủ, `POST /api/rides` trả `401` nếu thiếu token và `403` nếu không phải `customer`; `GET /api/rides`, `GET /api/rides/:id` và `PATCH /api/rides/:id/status` kiểm tra đúng chủ chuyến, tài xế được gán hoặc `admin` (`403` nếu truy cập chéo).
  - **Event Log chỉ dành cho Admin:** các phản hồi chuyến đi trả về cho khách/tài xế đã bỏ trường `events` (nhật ký quan trắc liên dịch vụ); chỉ `GET /api/admin/rides` và Admin mới thấy.
  - Gateway gắn security headers cho mọi phản hồi (`X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, CSP cho phép script từ unpkg + tile OpenStreetMap) và Leaflet 1.9.4 được nạp kèm SRI (`integrity` + `crossorigin`).
  - Giao diện tự phân quyền tab theo vai trò sau khi đăng nhập: Khách (`Đặt xe`, `Lịch sử và Giao dịch`), Tài xế (`Tài xế`, `Lịch sử và Giao dịch`), Admin (`Quản trị và Hệ thống` — tab Quản trị ẩn mặc định với tài khoản thường).
- **Hai State Machine & Eventual Consistency:**
  - Vòng đời chuyến đi: `SEARCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` (hủy `CANCELLED` hợp lệ; ở bước `IN_PROGRESS` chỉ tài xế được gán hoặc Admin mới được hủy sự cố kèm lý do).
  - Vòng đời thanh toán giả lập: `PENDING → CAPTURED | CANCELLED` (tiền mặt `cash`) và `AUTHORIZED → CAPTURED | REFUNDED` (ví trực tuyến giả lập `demo`). Khi Payment Service gặp sự cố đúng lúc hoàn thành chuyến, chuyến vẫn lưu `COMPLETED`, bật cờ `paymentSyncPending` để đồng bộ lại qua `POST /api/rides/:id/retry-payment`.
  - Điều phối Broadcast trong bán kính `15 km` (`MAX_DRIVER_MATCH_RADIUS_KM=15`), giới hạn quãng đường `50 km` (`MAX_RIDE_DISTANCE_KM=50`), hết giờ chờ mặc định `45 giây` (`OFFER_TIMEOUT_MS=45000`), delay đổi vị trí tài xế `5 giây` (`DRIVER_LOCATION_COOLDOWN_MS=5000`), và cờ `DEMO_SPAWN=1` hỗ trợ rải tài xế quanh điểm đón ngoài vùng khi demo.
- **Lưu trữ kép an toàn (`storage.js`):**
  - Cục bộ và Docker Compose: lưu tệp `data/<service>.json` với cơ chế ghi an toàn nguyên tử (ghi tệp `.tmp` rồi `renameSync`).
  - Cloud PaaS (Heroku + Neon PostgreSQL): khi có `DATABASE_URL`, tự động lưu vào 4 cơ sở dữ liệu PostgreSQL tách biệt (`user_db`, `driver_db`, `payment_db`, `ride_db`) qua TLS/SSL (`rejectUnauthorized: true`), tạo sẵn 4 `UNIQUE INDEX` (chống trùng SĐT, username, biển số xe và chống tạo 2 thanh toán cho cùng một chuyến), tự động đồng bộ lại bộ tài khoản demo chuẩn khi khởi động mà không ghi đè người dùng tự đăng ký, và khóa an toàn `REQUIRE_POSTGRES=1` / `DYNO` ngăn việc rơi nhầm về JSON cục bộ.

## Chạy trên máy cá nhân

Cài Node.js 18 trở lên (khuyến nghị Node.js 22), mở terminal trong thư mục dự án và chạy:

```powershell
npm install
npm start
```

Truy cập `http://localhost:3000`. Cần kết nối Internet để tải thư viện bản đồ Leaflet, lớp bản đồ OpenStreetMap, gợi ý địa điểm Photon và chỉ đường OSRM. Dữ liệu cục bộ lưu trong thư mục `data/`.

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

- `Dockerfile` sử dụng base image `node:22-alpine`, cài đặt phụ thuộc bằng `npm ci --omit=dev`, sao chép đầy đủ mã nguồn (`routing.js`, `services/`, `public/`, v.v.) và chạy dưới tài khoản không đặc quyền `USER node` (non-root).
- `docker-compose.yml` khởi tạo 5 container độc lập kèm `restart: unless-stopped`, `healthcheck`, `depends_on: condition: service_healthy`, mạng nội bộ Docker, các biến cấu hình điều phối (`OFFER_TIMEOUT_MS=45000`, `DRIVER_LOCATION_COOLDOWN_MS=5000`, `DEMO_SPAWN=1`, `MAX_DRIVER_MATCH_RADIUS_KM=15`, `MAX_RIDE_DISTANCE_KM=50`) và 4 named volume (`user_data`, `driver_data`, `payment_data`, `ride_data`) gắn vào `/data`.
- Lệnh `docker compose down` dừng các container nhưng vẫn giữ nguyên 4 volume dữ liệu.

## Triển khai 5 microservice lên Heroku + Neon PostgreSQL

- **URL demo (Gateway):** `https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com` *(Lưu ý: để tiết kiệm hạn mức dyno sinh viên ngoài giờ chấm/bảo vệ, cả 5 app được đưa về `web=0` — trả `HTTP 503` khi ngủ — và sẽ bật `web=1` trước buổi bảo vệ **14/12**).*

Dự án tách thành 5 app Heroku độc lập qua `Procfile` (`web: node boot.js`) và biến môi trường `SERVICE` (`user`, `driver`, `payment`, `ride`, `gateway`):

- `DATABASE_URL`: mỗi dịch vụ dùng một chuỗi kết nối **Neon PostgreSQL** riêng (`user_db`, `driver_db`, `payment_db`, `ride_db`) theo nguyên tắc *Database per service*.
- `INTERNAL_TOKEN`: đặt giống nhau trên cả 5 app để khóa mọi truy cập trực tiếp từ ngoài vào 4 dịch vụ nội bộ (`403`). **Bắt buộc** trên môi trường Cloud — nếu thiếu, dịch vụ sẽ thoát cảnh báo và sinh token ngẫu nhiên khiến các dịch vụ không gọi được nhau (fail-safe).
- `AUTH_SECRET`: khóa ký và xác thực Bearer Token người dùng trên các dịch vụ, đặt giống nhau trên cả 5 app (`gateway`, `user`, `driver`, `payment`, `ride`). Không còn fallback về `INTERNAL_TOKEN` hay chuỗi hardcode.
- `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`: URL HTTPS của từng app (không có dấu `/` ở cuối).
- `ADMIN_USERNAME` / `ADMIN_PASSWORD`: cấu hình tài khoản quản trị mặc định (mặc định `admin` / `admin`, lưu dạng hash `scryptSync` trong DB; nếu chưa đặt trên môi trường production sẽ ghi cảnh báo bảo mật khi khởi động).
- `REQUIRE_POSTGRES=1` (tự động kích hoạt khi phát hiện môi trường Heroku `DYNO`): ngăn dịch vụ khởi động bằng JSON tạm nếu thiếu `DATABASE_URL`.
- **Ràng buộc quy mô dyno:** `ride` và `payment` sử dụng khóa chống tranh chấp trong tiến trình kết hợp `SELECT ... FOR UPDATE` ở `storage.js`, nên giữ **1 dyno (`web=1`)** cho mỗi service khi chạy demo/bảo vệ.

## Tích hợp liên tục và đóng gói (CI/CD — GitHub Actions)

Workflow `.github/workflows/ci.yml` sử dụng Node.js 22 và tự động thực thi:
- **Job `test`** (trên Push vào `main` và Pull Request vào `main`): `npm ci`, kiểm tra cú pháp `node --check` cho toàn bộ mã nguồn (kể cả `routing.js`, `services/*.js`) và 7 tệp test, sau đó chạy `npm test` (`133/133` ca đạt).
- **Job `docker-build`** (trên Pull Request vào `main`): kiểm chứng đóng gói Docker image bằng `docker build`.
- **Job `publish-image`** (khi hợp nhất/push vào nhánh `main`): tự động đăng nhập và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`).

## Tài khoản mẫu (tự khởi tạo và đồng bộ khi khởi động)

| Vai trò | Số điện thoại / Tài khoản | Mật khẩu | Ghi chú |
|---|---|---|---|
| Khách hàng (`customer`) | `0911111111` | `123456` | Đặt xe, hủy chuyến và xem tab **Lịch sử và Giao dịch** |
| Tài xế `d1` (`driver`) | `0922222222` | `123456` | Nguyễn Minh · Honda Vision (`59-A1 234.56`), đã duyệt (`approved`) |
| Tài xế `d2` (`driver`) | `0922222223` | `123456` | Trần An · Yamaha Grande (`59-B2 456.78`), đã duyệt (`approved`) |
| Quản trị (`admin`) | `admin` | `admin` | Giám sát Health, xem Event Log phân tán, duyệt/từ chối/khóa tài xế |

## API chính qua Gateway

| Phương thức | Đường dẫn | Mục đích |
|---|---|---|
| `GET` | `/health`, `/api/health` | Kiểm tra Gateway và tổng hợp trạng thái, chế độ lưu trữ (`json` \| `postgres`) và độ trễ ms của 4 microservice |
| `GET` | `/api/config` | Lấy cấu hình hiển thị công khai từ Gateway |
| `POST` | `/api/auth/register`, `/api/auth/login` | Đăng ký Khách hàng hoặc Tài xế (`pending`); đăng nhập bằng SĐT chuẩn 10 số hoặc `username` (`admin`) |
| `GET` | `/api/auth/me` | Lấy hồ sơ người dùng (và hồ sơ tài xế nếu có) từ Bearer Token |
| `GET` | `/api/users/:id` | Tra cứu thông tin người dùng (kiểm tra chính chủ nếu có token; ẩn SĐT nếu không token) |
| `GET` | `/api/places`, `/api/places/reverse` | Gợi ý địa điểm cụ thể tại Việt Nam và tra địa chỉ từ tọa độ qua Photon/OSM |
| `GET` | `/api/route` | Lấy tuyến đường thực tế (`coordinates`, `distanceKm`, `durationMin`) từ OSRM |
| `GET` | `/api/drivers`, `/api/drivers/:id` | Danh sách tài xế `approved` (Admin thêm `?includeAll=1` để xem cả `pending`, `rejected`, `locked`) |
| `PATCH` | `/api/drivers/:id/status` | Admin duyệt (`approved`), từ chối (`rejected`) hoặc khóa (`locked`, chặn `409` nếu đang chạy `IN_PROGRESS`) |
| `PATCH` | `/api/drivers/:id/availability` | Tài xế đã duyệt bật/tắt Online hoặc Offline (chặn `409` khi đang bận) |
| `PATCH` | `/api/drivers/:id/location` | Tài xế đã duyệt cập nhật tọa độ trên bản đồ (kèm delay đồng bộ `5 giây`) |
| `POST` | `/api/drivers/:id/resubmit` | Tài xế bị từ chối (`rejected`) cập nhật lại phương tiện/biển số và nộp lại hồ sơ |
| `POST` | `/api/quote` | Tính tuyến đường thực tế OSRM, giá cước phía máy chủ và kiểm tra vùng phục vụ (`50 km` / bán kính `15 km`) |
| `POST` | `/api/rides` | Bắt buộc đăng nhập `customer` (`401`/`403`); khởi tạo chuyến `SEARCHING` và thanh toán `PENDING`/`AUTHORIZED` |
| `POST` | `/api/rides/:id/respond` | Tài xế `chấp nhận` (`accept` → `ASSIGNED`, ai nhận trước được trước) hoặc `từ chối` (`reject`) |
| `GET` | `/api/rides`, `/api/rides/:id` | Bắt buộc đăng nhập; xem danh sách/chi tiết chuyến đi kèm kiểm tra chủ chuyến/tài xế/Admin (`403` IDOR) |
| `PATCH` | `/api/rides/:id/status` | Chuyển vòng đời `ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` hoặc `CANCELLED`; `COMPLETED` chốt `CAPTURED`, hủy `AUTHORIZED` chuyển `REFUNDED` |
| `POST` | `/api/rides/:id/retry-payment` | Đồng bộ lại thanh toán khi Payment Service vừa phục hồi sau gián đoạn (`Eventual Consistency`) |
| `GET` | `/api/admin/rides` | Chỉ Admin (`401`/`403`); trả về các chuyến gần nhất kèm Event Log phân tán theo `x-request-id` |

## Kiểm thử tự động và kiểm chứng giao diện

- **Kiểm thử tự động (`npm test`):** Đạt **133 / 133 ca** (`0` thất bại, `6` suites trên `7` tệp kiểm thử):
  - `test/frontend-quote.test.js`: 85 ca (gợi ý địa điểm, báo giá OSRM, mở hộp đăng nhập khi chưa đăng nhập mà giữ nguyên điểm/giá, khóa nút khi gửi request, khôi phục chuyến có Bearer token).
  - `test/places.test.js`: 19 ca (tìm kiếm Photon, cache, giới hạn tần suất, tra ngược mở rộng).
  - `test/integration.test.js`: 11 ca / 3 suites (luồng bắt buộc đăng nhập `401`/`403`, chống xem/hủy chéo, lưu trữ bền vững khi khởi động lại, cô lập lỗi 503, `boot.js`, `INTERNAL_TOKEN` 403).
  - `test/state-machine-osrm.test.js`: 8 ca / 1 suite (lọc địa danh rộng `places.js`, OSRM + fallback, 2 State Machine, Broadcast ai nhận trước được trước, Lazy timeout `OFFER_TIMEOUT_MS`, Eventual Consistency `retry-payment`, giới hạn `50 km` / `15 km` và `DEMO_SPAWN`, delay đổi vị trí `429`).
  - `test/hardening.test.js`: 6 ca / 1 suite (chống IDOR, từ chối/nộp lại hồ sơ, cấm khóa tài xế đang chạy chuyến, cấm tài xế tự đặt chuyến `403`, tự đồng bộ nâng cấp seed user, `REQUIRE_POSTGRES=1`, kiểm tra đăng nhập `admin`/`admin`, ẩn tab Quản trị mặc định).
  - `test/lifecycle-auth.test.js`: 3 ca / 1 suite (đăng nhập 4 tài khoản mẫu dễ nhớ, SĐT Grab VN 10 số, RBAC duyệt/khóa tài xế, vòng đời chuyến tiền mặt `COMPLETED → CAPTURED`).
  - `test/gateway-places.test.js`: 1 ca (Gateway tích hợp `/api/places` và `/api/places/reverse`).
- **Kiểm tra thực tế trên trình duyệt Chrome:**
  - Xác minh trên `http://localhost:3000`: mở web hiển thị cổng **Đăng nhập / Đăng ký** bắt buộc (ẩn `#appWorkspace`), không còn `#name` hay nút `Vào nhanh`; đăng nhập `0911111111`/`123456` mở đúng tab Đặt xe cùng bản đồ OSM rõ nét, xem báo giá (`0,86 km` · `2 phút` · `19.000 ₫`), đặt/hủy chuyến sạch sẽ; đăng nhập kiểm tra cả `0922222222`, `0922222223` và `admin`/`admin` với **0 Console errors / 0 Page Errors / 0 lỗi CSP**.

## Phạm vi và Hướng phát triển

- **Phạm vi mô phỏng của đồ án:** Tọa độ tài xế và chuyển động xe dọc tuyến đường được mô phỏng trên máy chủ theo thời gian nhân hệ số `SIM_SPEED_MULTIPLIER` (chưa gắn GPS thiết bị di động thật), và phương thức ví trực tuyến (`demo`) cùng các trạng thái `AUTHORIZED` / `CAPTURED` / `REFUNDED` là **giả lập**, không phát sinh giao dịch tiền thật.
- **Hướng phát triển tiếp theo:** Tích hợp kết nối thời gian thực hai chiều (WebSocket/SSE) cho định vị GPS thiết bị thật, tích hợp cổng thanh toán thực kèm khóa chống trùng lặp (`idempotency key`) và đối soát giao dịch, cùng kiểm thử chịu tải đồng thời cao trên môi trường Cloud.

## Tài liệu chi tiết trong thư mục `docs/`

- [Hướng dẫn sử dụng giao diện (Phần 1)](docs/frontend-guide.md)
- [Bảng API & sơ đồ trình tự đặt xe (Phần 2)](docs/backend-api.md)
- [Hướng dẫn triển khai Docker, Heroku + Neon & báo cáo (Phần 3)](docs/deploy-report.md)
- [Hướng dẫn đọc code CloudRide cho người mới](docs/HUONG_DAN_DOC_CODE.md)
