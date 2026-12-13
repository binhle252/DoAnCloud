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
  - Mỗi phút, User giới hạn 20 lượt đăng nhập cho mỗi tài khoản (`LOGIN_RATE_LIMIT_MAX`), 100 lượt đăng nhập cho mỗi IP (`LOGIN_IP_RATE_LIMIT_MAX`) và 10 lượt đăng ký cho mỗi IP (`REGISTER_RATE_LIMIT_MAX`). Các cách viết cùng một số điện thoại được tính chung. Gateway giới hạn mỗi IP ở 30 lượt báo giá (`QUOTE_RATE_LIMIT_MAX`) và 60 lượt tra cứu địa điểm hoặc tuyến đường (`RELAY_RATE_LIMIT_MAX`). Vượt mức sẽ nhận HTTP `429`. Bộ đếm nằm trong từng tiến trình và đặt lại khi khởi động lại.
  - Trên trang quản trị, chỉ quản trị viên được xem danh sách kèm biển số và vị trí. Tài xế xem thông tin riêng của mình qua `GET /api/drivers/:id`.
  - **Giới hạn 1 chuyến đang mở / khách hàng** (`SINGLE_ACTIVE_RIDE=1` mặc định, tắt bằng `SINGLE_ACTIVE_RIDE=0`).
  - Khi hai yêu cầu đặt xe của cùng một khách hoặc hai yêu cầu nhận chuyến của cùng một tài xế đến đồng thời, Ride chặn yêu cầu trùng bằng HTTP `409`. Nếu khách đóng tab trước khi hết thời gian tìm xe, lần tra cứu hoặc đặt lại tiếp theo sẽ xử lý chuyến quá hạn.
  - Nếu khách mất kết nối sau khi đặt xe và lần thử lại báo trùng, giao diện tìm chuyến đang mở của chính khách đó. Nếu báo giá ban đầu chưa có tài xế rảnh, khách có thể bấm **Tìm lại tài xế** khi tài xế bật trực tuyến.
  - Khi Driver tạm ngừng, khách vẫn xem được lịch sử và hủy chuyến ở các bước cho phép nếu Ride còn hoạt động. Hồ sơ tài xế có thể tạm trống. Trang quản trị hiển thị riêng tình trạng dịch vụ, nhật ký chuyến và danh sách tài xế.
  - Các khóa tạm theo số điện thoại, khách hàng, tài xế và chuyến nằm trong bộ nhớ của từng dịch vụ. Cấu hình này dùng một tiến trình cho mỗi dịch vụ. Khi chạy nhiều bản sao của cùng một dịch vụ, cần phối hợp khóa qua cơ sở dữ liệu hoặc cơ chế dùng chung.
  - Hỗ trợ chuẩn số điện thoại di động Việt Nam **10 chữ số** (đầu `03/05/07/08/09`, tự chuẩn hóa `+84` / `84`).
  - **Bắt buộc đăng nhập ngay từ đầu (Login Gate):** Khi mở ứng dụng ở trạng thái chưa đăng nhập, giao diện chỉ hiển thị màn hình **Đăng nhập / Đăng ký** (ẩn toàn bộ tab, form đặt xe và bản đồ phía sau). Sau khi đăng nhập đúng vai trò mới mở không gian làm việc tương ứng (`Đặt xe` cho Khách, `Tài xế`, `Quản trị và Hệ thống`); đăng xuất lập tức quay lại màn hình Đăng nhập. Phía máy chủ, `POST /api/rides` trả `401` nếu thiếu token và `403` nếu không phải `customer`; `GET /api/rides`, `GET /api/rides/:id` và `PATCH /api/rides/:id/status` kiểm tra đúng chủ chuyến, tài xế được gán hoặc `admin` (`403` nếu truy cập chéo).
  - **Event Log chỉ dành cho Admin:** các phản hồi chuyến đi trả về cho khách/tài xế đã bỏ trường `events` (nhật ký quan trắc liên dịch vụ); chỉ `GET /api/admin/rides` và Admin mới thấy.
  - Gateway gắn security headers cho mọi phản hồi (`X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, CSP cho phép script từ unpkg + tile OpenStreetMap) và Leaflet 1.9.4 được nạp kèm SRI (`integrity` + `crossorigin`).
  - Giao diện tự phân quyền tab theo vai trò sau khi đăng nhập: Khách (`Đặt xe`, `Lịch sử và Giao dịch`), Tài xế (`Tài xế`, `Lịch sử và Giao dịch`), Admin (`Quản trị và Hệ thống` — tab Quản trị ẩn mặc định với tài khoản thường).
- **Hai State Machine & Eventual Consistency:**
  - Vòng đời chuyến đi: `SEARCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` (hủy `CANCELLED` hợp lệ; ở bước `IN_PROGRESS` chỉ tài xế được gán hoặc Admin mới được hủy sự cố kèm lý do).
  - Với tiền mặt, giao dịch chuyển từ `PENDING` sang `CAPTURED` hoặc `CANCELLED`. Với ví giả lập, giao dịch chuyển từ `AUTHORIZED` sang `CAPTURED` hoặc `REFUNDED`. Nếu Payment ngừng khi hoàn thành hoặc hủy chuyến, Ride lưu trạng thái chuyến và đặt `paymentSyncPending`. Khi Payment hoạt động lại, quản trị viên bấm **Đồng bộ thanh toán treo** ở đầu nhật ký. Tài xế đã nhận chuyến cũng có thể đồng bộ từ lịch sử. Chuyến hủy trước khi có tài xế cần quản trị viên xử lý.
  - Tìm tài xế rảnh trong bán kính `5 km` (`MAX_DRIVER_MATCH_RADIUS_KM=5`). Mặc định `DEMO_SPAWN=0` để giữ nguyên vị trí tài xế. Chuyến đi dài tối đa `50 km` (`MAX_RIDE_DISTANCE_KM=50`). Tài xế có `45 giây` để trả lời (`OFFER_TIMEOUT_MS=45000`) và cần chờ `5 giây` sau khi đổi vị trí (`DRIVER_LOCATION_COOLDOWN_MS=5000`).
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

Khi demo, mở một tab tài xế trước, đăng nhập, chọn vị trí gần điểm đón và kiểm tra nút **Đang trực tuyến**. Sau đó, mở tab khách để đặt xe và một tab quản trị nếu cần. Mỗi tab có phiên đăng nhập riêng trong `sessionStorage`. Nhấn F5 vẫn giữ đúng vai trò. Nếu dịch vụ User tạm ngừng khi tải lại, giao diện chờ xác minh phiên và hướng dẫn thử lại.

Khách xem được số tài xế đã duyệt, đang online và rảnh trong phạm vi 5 km quanh điểm đón. Nếu hết xe, bấm **Tìm lại tài xế** khi có tài xế quay lại. Máy chủ kiểm tra lại trước khi tạo thanh toán. Tài xế xem tên điểm đón và điểm đến trên thẻ chuyến. Khi nhận chuyến, tài xế vẫn phải ở trong phạm vi 5 km. Trong lúc nhận hoặc thực hiện chuyến, hệ thống khóa việc đổi vị trí thủ công.

Mỗi tab tài xế báo kết nối khi mở, sau đó cứ 15 giây báo lại. Nhiều tab cùng tài khoản chỉ tính một xe. Khi máy chủ nhận tín hiệu đóng tab cuối hoặc đăng xuất khỏi tab cuối, tài xế chuyển sang offline. Nếu mất mạng hoặc trình duyệt tắt đột ngột, kết nối hết hạn sau 75 giây tính từ tín hiệu gần nhất (`DRIVER_PRESENCE_TTL_MS=75000`). Chuyến đã nhận vẫn được giữ. Mở lại tab sẽ khôi phục lựa chọn nhận chuyến trước đó, kể cả khi tài xế đã chủ động tắt nhận chuyến.

Driver Service giữ danh sách tab trong bộ nhớ của một tiến trình. Sau khi dịch vụ khởi động lại, tab còn mở sẽ tự báo kết nối ở lần gửi tiếp theo. Nếu chạy nhiều bản sao Driver, cần dùng kho chung có thời hạn cho các kết nối này.

Để chạy toàn bộ bộ kiểm thử tự động:

```powershell
npm test
```

## Chạy bằng Docker Compose

Cài Node.js và mở Docker Desktop. Lần đầu chạy `npm run setup:docker` để tạo hai khóa ngẫu nhiên trong `.env`. Lệnh giữ nguyên các khóa đã có. Git và Docker đều bỏ qua tệp này.

```powershell
npm run setup:docker
docker compose up --build -d
docker compose ps
```

Truy cập `http://localhost:3000`.

- `Dockerfile` sử dụng base image `node:22-alpine`, cài đặt phụ thuộc bằng `npm ci --omit=dev`, sao chép đầy đủ mã nguồn (`routing.js`, `services/`, `public/`, v.v.) và chạy dưới tài khoản không đặc quyền `USER node` (non-root).
- `docker-compose.yml` khởi tạo 5 container độc lập kèm `restart: unless-stopped`, `healthcheck`, `depends_on: condition: service_healthy`, mạng nội bộ Docker, các biến cấu hình điều phối (`OFFER_TIMEOUT_MS=45000`, `DRIVER_LOCATION_COOLDOWN_MS=5000`, `DEMO_SPAWN=0`, `MAX_DRIVER_MATCH_RADIUS_KM=5`, `MAX_RIDE_DISTANCE_KM=50`) và 4 named volume (`user_data`, `driver_data`, `payment_data`, `ride_data`) gắn vào `/data`.
- Lệnh `docker compose down` dừng các container nhưng vẫn giữ nguyên 4 volume dữ liệu.

## Triển khai 5 microservice lên Heroku + Neon PostgreSQL

- **URL demo (Gateway):** `https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com` *(Lưu ý: để tiết kiệm hạn mức dyno sinh viên ngoài giờ chấm/bảo vệ, cả 5 app được đưa về `web=0` — trả `HTTP 503` khi ngủ — và sẽ bật `web=1` trước buổi bảo vệ **14/12**).*

Dự án tách thành 5 app Heroku độc lập qua `Procfile` (`web: node boot.js`) và biến môi trường `SERVICE` (`user`, `driver`, `payment`, `ride`, `gateway`):

- `DATABASE_URL`: mỗi dịch vụ dùng một chuỗi kết nối **Neon PostgreSQL** riêng (`user_db`, `driver_db`, `payment_db`, `ride_db`) theo nguyên tắc *Database per service*.
- `INTERNAL_TOKEN`: đặt giống nhau trên cả 5 app để khóa mọi truy cập trực tiếp từ ngoài vào 4 dịch vụ nội bộ (`403`). **Bắt buộc** trên môi trường Cloud — nếu thiếu, dịch vụ sẽ thoát cảnh báo và sinh token ngẫu nhiên khiến các dịch vụ không gọi được nhau (fail-safe).
- `AUTH_SECRET`: khóa ký và xác thực Bearer Token người dùng trên các dịch vụ, đặt giống nhau trên cả 5 app (`gateway`, `user`, `driver`, `payment`, `ride`). Không còn fallback về `INTERNAL_TOKEN` hay chuỗi hardcode.
- `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL`: URL HTTPS của từng app (không có dấu `/` ở cuối).
- Trên User Service, đặt `ADMIN_USERNAME` và `ADMIN_PASSWORD` cho quản trị viên, `DEMO_PASSWORD` cho 13 tài khoản mẫu. Nếu bỏ trống, mật khẩu mặc định lần lượt là `admin` và `123456`. Chỉ dùng các giá trị này khi thử nghiệm trong môi trường riêng. Khi khởi động, User cập nhật mật khẩu tài khoản mẫu theo cấu hình và giữ nguyên tài khoản tự đăng ký.
- `REQUIRE_POSTGRES=1` (tự động kích hoạt khi phát hiện môi trường Heroku `DYNO`): ngăn dịch vụ khởi động bằng JSON tạm nếu thiếu `DATABASE_URL`.
- **Ràng buộc quy mô dyno:** `ride` và `payment` sử dụng khóa chống tranh chấp trong tiến trình kết hợp `SELECT ... FOR UPDATE` ở `storage.js`, nên giữ **1 dyno (`web=1`)** cho mỗi service khi chạy demo/bảo vệ.

## Tích hợp liên tục và đóng gói (CI/CD — GitHub Actions)

Workflow `.github/workflows/ci.yml` sử dụng Node.js 22 và tự động thực thi:
- Khi có push hoặc pull request vào `main`, job `test` chạy `npm ci`, kiểm tra cú pháp mã nguồn và 7 tệp kiểm thử bằng `node --check`, rồi chạy `npm test`.
- **Job `docker-build`** (trên Pull Request vào `main`): kiểm chứng đóng gói Docker image bằng `docker build`.
- **Job `publish-image`** (khi hợp nhất/push vào nhánh `main`): tự động đăng nhập và đẩy Docker image (`:latest` và `:<sha>`) lên GitHub Container Registry (`ghcr.io`).

## Tài khoản mẫu (tự khởi tạo và đồng bộ khi khởi động)

| Vai trò | Số điện thoại / Tài khoản | Mật khẩu | Ghi chú |
|---|---|---|---|
| Khách hàng | `0398476100`, `0398476101`, `0398476102` | `123456` | Sơn, Bình, Khôi theo thứ tự |
| Tài xế `d1` đến `d3` | `0398476103`, `0398476104`, `0398476105` | `123456` | Sơn2, Bình2, Khôi2 theo thứ tự |
| Tài xế `d4` đến `d10` | `0398476106` đến `0398476112` | `123456` | test1 đến test7 theo thứ tự |
| Quản trị (`admin`) | `admin` | `admin` | Giám sát Health, xem Event Log phân tán, duyệt/từ chối/khóa tài xế |

`services/demo-data.js` khai báo 3 khách, 10 tài xế đã duyệt và một quản trị viên. Các điểm xuất phát mô phỏng nằm quanh PTIT TP.HCM, 97 Man Thiện. Khi chạy thử, có thể chọn điểm đón gần `10.84773, 106.78593`. Mỗi tài xế phải mở ứng dụng và bật nhận chuyến mới được tính. Vị trí đã thay đổi được giữ lại khi khởi động lại. Số `0398476113` chưa gán cho tài khoản mẫu nào.

## Mã bản ghi

| Bảng | Ví dụ | Liên kết |
|---|---|---|
| `cloudride_user` | `user1`, `user2` | Khách mẫu từ `user1` đến `user3`, tài xế từ `user4` đến `user13`, quản trị viên là `user14`. Tài khoản tạo sau dùng số tiếp theo. |
| `cloudride_driver` | `d1`, `d2` | Trường `driverId` của tài khoản tài xế trỏ tới hồ sơ này. |
| `cloudride_ride` | `ride1`, `ride2` | `userId` chỉ khách đặt xe, `driverId` chỉ tài xế nhận chuyến. Trên giao diện, `ride1` có mã `CR-1`. |
| `cloudride_payment` | `payment1`, `payment2` | Xem `rideId` để biết giao dịch thuộc chuyến nào. |

Mỗi dịch vụ cấp số độc lập. PostgreSQL dùng sequence, còn chế độ JSON lưu bộ đếm trong tệp `.seq` cạnh tệp dữ liệu. Số đã cấp có thể bị bỏ qua nếu yêu cầu thất bại. Khi đối chiếu thông tin giữa các bảng, hãy dùng trường liên kết. Trên Neon, chọn **Sort → id → Ascending** để xem theo phần số của mã.

## API chính qua Gateway

| Phương thức | Đường dẫn | Mục đích |
|---|---|---|
| `GET` | `/health`, `/api/health` | Kiểm tra Gateway và tổng hợp trạng thái, chế độ lưu trữ (`json` \| `postgres`) và độ trễ ms của 4 microservice |
| `GET` | `/api/config` | Lấy cấu hình hiển thị công khai từ Gateway |
| `POST` | `/api/auth/register`, `/api/auth/login` | Đăng ký Khách hàng hoặc Tài xế (`pending`); đăng nhập bằng SĐT chuẩn 10 số hoặc `username` (`admin`) |
| `GET` | `/api/auth/me` | Lấy hồ sơ người dùng (và hồ sơ tài xế nếu có) từ Bearer Token |
| `GET` | `/api/users/:id` | Chỉ chủ tài khoản và quản trị viên có quyền xem hồ sơ |
| `GET` | `/api/places`, `/api/places/reverse` | Gợi ý địa điểm cụ thể tại Việt Nam và tra địa chỉ từ tọa độ qua Photon/OSM |
| `GET` | `/api/route` | Lấy tuyến đường thực tế (`coordinates`, `distanceKm`, `durationMin`) từ OSRM |
| `GET` | `/api/drivers`, `/api/drivers/:id` | Danh sách tài xế `approved` (Admin thêm `?includeAll=1` để xem cả `pending`, `rejected`, `locked`) |
| `PATCH` | `/api/drivers/:id/status` | Trả `409` nếu quản trị viên khóa, từ chối hoặc đưa tài xế về trạng thái chờ duyệt khi đang nhận chuyến, đến đón hoặc chở khách. |
| `PATCH` | `/api/drivers/:id/availability` | Tài xế đã duyệt bật/tắt Online hoặc Offline (chặn `409` khi đang bận) |
| `POST` | `/api/drivers/:id/presence` | Tài xế báo tab đang mở hoặc đã đóng bằng `{ tabId, active }`. Chỉ được cập nhật tài khoản của chính mình. |
| `PATCH` | `/api/drivers/:id/location` | Tài xế đã duyệt có thể đổi vị trí khi rảnh và cần chờ 5 giây trước khi nhận chuyến. Trả `409` nếu đang nhận hoặc thực hiện chuyến. |
| `POST` | `/api/drivers/:id/resubmit` | Tài xế bị từ chối (`rejected`) cập nhật lại phương tiện/biển số và nộp lại hồ sơ |
| `POST` | `/api/quote` | Trả tuyến đường, giá và `nearbyDriverCount` trong bán kính `5 km`. Giới hạn chuyến đi là `50 km`. |
| `POST` | `/api/rides` | Khách hàng đăng nhập để tạo chuyến `SEARCHING` và thanh toán `PENDING`/`AUTHORIZED`. Giao diện gửi `expectedFare` để đối chiếu với giá máy chủ. Nếu giá đã đổi, Ride trả `409 FARE_CHANGED` trước khi tạo giao dịch. |
| `POST` | `/api/rides/:id/respond` | Tài xế `chấp nhận` (`accept` → `ASSIGNED`, ai nhận trước được trước) hoặc `từ chối` (`reject`) |
| `GET` | `/api/rides`, `/api/rides/:id` | Bắt buộc đăng nhập; xem danh sách/chi tiết chuyến đi kèm kiểm tra chủ chuyến/tài xế/Admin (`403` IDOR) |
| `PATCH` | `/api/rides/:id/status` | Chuyển vòng đời `ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` hoặc `CANCELLED`; `COMPLETED` chốt `CAPTURED`, hủy `AUTHORIZED` chuyển `REFUNDED` |
| `POST` | `/api/rides/:id/retry-payment` | Sau khi Payment Service hoạt động trở lại, tài xế hoặc quản trị viên có thể đồng bộ lại giao dịch. Nếu một lần đồng bộ đang chạy, yêu cầu trùng trả `409`. |
| `GET` | `/api/admin/rides` | Chỉ Admin được xem 50 chuyến gần nhất và các chuyến cũ còn chờ đồng bộ thanh toán, kèm nhật ký theo `x-request-id`. Giao diện hiển thị 15 chuyến gần nhất và ghim mọi giao dịch chờ đồng bộ lên đầu. |

## Kiểm thử tự động và kiểm chứng giao diện

- **Kiểm thử tự động trên máy** bằng `npm test` đạt **185/185 ca** trong 6 nhóm và 7 tệp kiểm thử.
  - `test/frontend-quote.test.js` gồm 115 ca mô phỏng giao diện khách, tài xế và quản trị viên. Các tình huống gồm đổi giá, khôi phục chuyến, theo dõi xe trên bản đồ, mất kết nối, hủy khi mạng chậm, đổi phiên, duyệt tài xế, khóa vị trí, kết nối theo tab, hiển thị địa chỉ tài xế và vị trí mô phỏng trong chuyến, tìm giao dịch chờ đồng bộ.
  - `test/places.test.js`: 19 ca (tìm kiếm Photon, cache, giới hạn tần suất, tra ngược mở rộng).
  - `test/integration.test.js`: 12 ca / 3 suites (luồng bắt buộc đăng nhập `401`/`403`, chống xem/hủy chéo, lưu trữ bền vững khi khởi động lại, cô lập lỗi 503, `boot.js`, `INTERNAL_TOKEN` 403).
  - `test/state-machine-osrm.test.js` gồm 27 ca kiểm tra hạn mức API theo IP, bộ tài khoản PTIT, địa danh, tính tuyến đường, đổi giá khi OSRM phục hồi, đăng ký trùng, đặt và nhận chuyến đồng thời, hết hạn tìm xe, tự gán, đổi vị trí, điều phối giữa hai thành phố, giới hạn 5 km, đóng tab và mất kết nối, gián đoạn Driver và đồng bộ lại thanh toán, kể cả khoản hoàn tiền đã nằm ngoài 50 chuyến gần nhất.
  - `test/hardening.test.js`: 8 ca / 1 suite (đường dẫn sai, mất kết nối PostgreSQL rỗi, chống IDOR, từ chối/nộp lại hồ sơ, cấm khóa tài xế đang chạy chuyến, cấm tài xế tự đặt chuyến `403`, tự đồng bộ nâng cấp seed user, `REQUIRE_POSTGRES=1`, kiểm tra đăng nhập `admin`/`admin`, ẩn tab Quản trị mặc định).
  - `test/lifecycle-auth.test.js`: 3 ca / 1 suite (đăng nhập tài khoản mẫu, SĐT Grab VN 10 số, RBAC duyệt/khóa tài xế, vòng đời chuyến tiền mặt `COMPLETED → CAPTURED`).
  - `test/gateway-places.test.js`: 1 ca (Gateway tích hợp `/api/places` và `/api/places/reverse`).
- **Kiểm tra thực tế trên trình duyệt Chrome:**
  - Trên máy cục bộ, mở 10 tab tài xế khác nhau và chọn điểm đón ở PTIT. Số xe gần điểm đón tăng từ 0 lên 10 rồi trở về 0 sau khi đóng hết các tab. Nếu tài xế cuối rời trang trước lúc khách xác nhận, hệ thống từ chối tạo chuyến. Nếu tài xế đã nhận chuyến thì có thể đăng nhập lại để tiếp tục.

## Phạm vi và Hướng phát triển

- **Phạm vi mô phỏng của đồ án:** Tọa độ tài xế và chuyển động xe dọc tuyến đường được mô phỏng trên máy chủ theo thời gian nhân hệ số `SIM_SPEED_MULTIPLIER` (chưa gắn GPS thiết bị di động thật), và phương thức ví trực tuyến (`demo`) cùng các trạng thái `AUTHORIZED` / `CAPTURED` / `REFUNDED` là **giả lập**, không phát sinh giao dịch tiền thật.
- **Hướng phát triển tiếp theo:** Tích hợp kết nối thời gian thực hai chiều (WebSocket/SSE) cho định vị GPS thiết bị thật, tích hợp cổng thanh toán thực kèm khóa chống trùng lặp (`idempotency key`) và đối soát giao dịch, cùng kiểm thử chịu tải đồng thời cao trên môi trường Cloud.

## Tài liệu chi tiết trong thư mục `docs/`

- [Hướng dẫn sử dụng giao diện (Phần 1)](docs/frontend-guide.md)
- [Bảng API & sơ đồ trình tự đặt xe (Phần 2)](docs/backend-api.md)
- [Hướng dẫn triển khai Docker, Heroku + Neon & báo cáo (Phần 3)](docs/deploy-report.md)
- [Hướng dẫn đọc code CloudRide cho người mới](docs/HUONG_DAN_DOC_CODE.md)
