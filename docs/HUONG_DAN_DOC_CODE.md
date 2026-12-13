# Hướng dẫn đọc code CloudRide cho người mới

Tài liệu này giúp sinh viên nắm kiến thức cơ bản về HTML/CSS/JavaScript/HTTP có thể đọc hiểu toàn bộ mã nguồn dự án **CloudRide** trong khoảng **15 phút**.

---

## 1. Tổng quan trong 30 giây

CloudRide là ứng dụng đặt xe kiến trúc **Microservices**, viết bằng **Node.js thuần** (không dùng Express hay React nên không có cấu trúc phức tạp). Hệ thống gồm **5 chương trình chạy song song**:

1. **API Gateway (`gateway.js`, cổng 3000):** Cổng duy nhất nhận yêu cầu từ trình duyệt, phục vụ giao diện web, tìm địa điểm (`places.js`) và chỉ đường OSRM (`routing.js`).
2. **User Service (`services/user.js`, cổng 3001):** Đăng ký SĐT 10 số chuẩn VN, đăng nhập, quản lý tài khoản và xác thực Token.
3. **Driver Service (`services/driver.js`, cổng 3002):** Quản lý tài xế, duyệt/từ chối/khóa tài xế (Admin), Online/Offline, nộp lại hồ sơ và cập nhật tọa độ kèm delay 5 giây. Hàm `handlePresence` theo dõi từng tab. Hàm `liveProfile` chỉ báo trực tuyến khi tài xế bật nhận chuyến và còn ít nhất một tab đang kết nối.
4. **Payment Service (`services/payment.js`, cổng 3003):** Tạo, giữ tiền tạm (`AUTHORIZED`), chốt (`CAPTURED`), hủy hoặc hoàn tiền giả lập (`REFUNDED`) hỗ trợ idempotent.
5. **Ride Service (`services/ride.js`, cổng 3004):** Báo giá OSRM, kiểm tra đăng nhập khách hàng, điều phối Broadcast (ai nhận trước được trước) trong bán kính 5 km, quản lý State Machine chuyến đi và ghi Event Log phân tán theo `x-request-id`.

---

## 2. Sơ đồ đường đi của một yêu cầu

```text
+--------------------------------------------------+
| Trình duyệt người dùng                           |
|   - public/index.html : Khung giao diện 4 Tab    |
|   - public/style.css  : Màu sắc, bố cục đáp ứng  |
|   - public/app.js     : Bản đồ & Đặt xe          |
|   - public/portal.js  : Đăng nhập & 3 Tab còn lại|
+--------------------+-----------------------------+
                     | Gọi API: /api/... (+ Bearer Token)
                     v
+--------------------+-----------------------------+
| API Gateway (gateway.js - cổng 3000)             |
|   - Phục vụ file web trong thư mục public/       |
|   - Tra cứu Photon (places.js) & OSRM (routing.js)|
|   - Gắn x-internal-token, x-via-gateway & reqId  |
|   - Chuyển tiếp /api/* đúng microservice         |
+--+-----------+-----------+-----------+-----------+
   |           |           |           |
   v           v           v           v
+------+   +--------+  +--------+  +-------+
| user |   | driver |  |payment |  | ride  |  <-- Đều nạp từ service.js
| 3001 |   |  3002  |  |  3003  |  3004  |      + logic tách tại services/*.js
+--+---+   +---+----+  +---+----+  +---+---+
   |           |           |           |
   +-----------+-----+-----+-----------+
                     | Đọc / ghi dữ liệu
                     v
+--------------------------------------------------+
| Lớp lưu trữ dữ liệu (storage.js)                 |
|   - Có DATABASE_URL -> PostgreSQL (Neon TLS)     |
|   - Không có        -> File data/*.json (atomic) |
+--------------------------------------------------+
```

---

## 3. Lộ trình đọc code từ dễ đến khó (9 bước)

Bạn nên mở các file đúng theo thứ tự dưới đây để hiểu từ tổng quan tới chi tiết:

| Thứ tự | Mở file | Làm gì? | Điểm nên xem trước |
| :---: | :--- | :--- | :--- |
| 1 | `boot.js` | Khởi động 1 dịch vụ trên Docker hoặc Heroku dựa vào biến môi trường `SERVICE` | Vài dòng `if / else if` ngắn gọn |
| 2 | `start.js` | Chạy thử cả 5 chương trình cùng lúc ở máy cá nhân bằng `npm start` | Biến `ports` và vòng lặp `spawn(...)` |
| 3 | `auth.js` | Băm mật khẩu và tạo/kiểm tra Token đăng nhập (`AUTH_SECRET`) | 5 hàm: `hashPassword`, `verifyPassword`, `signToken`, `verifyToken`, `publicUser` |
| 4 | `gateway.js` | Nhận mọi request từ trình duyệt, đo latency `/api/health` và chuyển tiếp | `apiRoutes`, `proxyApiRequest`, `checkServicesHealth`, `handleRouteLookup` |
| 5 | `storage.js` | Lưu trữ dữ liệu (tự chọn file JSON atomic hoặc PostgreSQL Neon kèm `UNIQUE INDEX` và đồng bộ seed demo) | `createJsonStore`, `createPostgresStore`, `isSeedUserOutdated`, `createStore` |
| 6 | `places.js` & `routing.js` | Tìm địa điểm (lọc bỏ tỉnh/thành phố/quận) và tính tuyến OSRM kèm fallback | `normalizePlaces`, `createRouteService`, `interpolateAlongPolyline` |
| 7 | `service.js` | Hạ tầng chung 4 Microservice: State Machine, nội suy xe mô phỏng, gọi HTTP nội bộ + Event Log | `RIDE_TRANSITIONS`, `PAYMENT_TRANSITIONS`, `callInternalService`, `computeSimulatedDriverPos` |
| 8 | `services/user.js`, `driver.js`, `payment.js`, `ride.js` | Nghiệp vụ riêng của từng microservice đã tách gọn | `handleCreateRide`, `handleRespondRide`, `handleUpdateRideStatus`, `handleRetryPayment` |
| 9 | `public/index.html` → `public/portal.js` → `public/app.js` | Giao diện web phân quyền theo vai trò, bản đồ OSRM và theo dõi chuyến 3 giây | Xem comment đánh số ở đầu mỗi file |

---

## 4. Giải thích 6 khái niệm kỹ thuật dễ gặp trong code

1. **Tại sao dùng `service.js` làm lõi chung rồi tách route vào `services/*.js`?**
   - Trong `service.js`, biến `serviceName = process.argv[2]` cho biết tiến trình hiện tại là `'user'`, `'driver'`, `'payment'` hay `'ride'`.
   - Phần cấu hình chung (`callInternalService`, `requireAuth`, `computeSimulatedDriverPos`) giữ trong `service.js`, còn logic từng dịch vụ tách thành 4 module nhỏ dễ đọc trong thư mục `services/`.

2. **Phân biệt `x-internal-token` (`INTERNAL_TOKEN`) và `Bearer token` (`AUTH_SECRET`):**
   - `x-internal-token`: Là khóa nội bộ giữa `gateway.js` và 4 service, giúp ngăn người ngoài gọi thẳng vào cổng `3001–3004` hoặc URL Heroku nội bộ bỏ qua Gateway (`403`).
   - `Authorization: Bearer <token>`: Là token đăng nhập của người dùng (Khách hàng, Tài xế, Admin) do `auth.js` ký HMAC-SHA256 bằng khóa riêng `AUTH_SECRET`.

3. **Tại sao phải băm mật khẩu với `scryptSync` và `salt`?**
   - Không bao giờ lưu mật khẩu thô (`"123456"` hoặc `"admin"`) trong database.
   - Mỗi người dùng có một chuỗi ngẫu nhiên gọi là `salt`, ghép cùng mật khẩu rồi băm thành `<salt>:<chuoi_bam_hex>` nên hai người dùng trùng mật khẩu vẫn có chuỗi băm khác nhau.

4. **Tại sao `storage.js` có 2 chế độ (JSON và PostgreSQL) và ghi qua file `.tmp`?**
   - Khi chạy Docker Compose (4 volume `/data`) hoặc máy cá nhân (không có `DATABASE_URL`), dữ liệu lưu thành file `data/<service>.json`. Khi ghi, code ghi ra file `.tmp` trước rồi mới đổi tên (`renameSync`) để nếu container bị tắt đột ngột thì file JSON chính không bị hỏng.
   - Khi deploy lên Heroku + Neon Cloud (có `DATABASE_URL` và khóa `REQUIRE_POSTGRES=1` / `DYNO`), hệ thống lưu vào 4 bảng PostgreSQL (`cloudride_user`, `cloudride_driver`, `cloudride_payment`, `cloudride_ride`) kèm `UNIQUE INDEX` chống trùng dữ liệu, và tự đồng bộ lại 14 tài khoản mẫu trong `services/demo-data.js` nếu bản ghi cũ còn SĐT trước đây.

5. **Bắt buộc đăng nhập, RBAC 3 vai trò và chống IDOR được kiểm tra ở đâu?**
   - Trên giao diện (`public/app.js` + `public/portal.js`): khách chưa đăng nhập vẫn xem được báo giá OSRM, nhưng bấm **Xác nhận đặt xe** sẽ phát sự kiện `cloudride:require-login` mở modal đăng nhập mà không làm mất điểm đón/đến.
   - Ở Backend (`services/ride.js` & `service.js`): `POST /rides` kiểm tra `requireAuth(req)` và bắt buộc `actor.role === 'customer'` (`401`/`403`); `GET /rides`, `GET /rides/:id` và `PATCH /rides/:id/status` kiểm tra đúng chủ chuyến, tài xế được gán hoặc Admin (`403` nếu truy cập chéo).

6. **Hai State Machine và nhất quán cuối cùng (Eventual Consistency):**
   - Chuyến đi đi qua `SEARCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED` (hoặc `CANCELLED`), được kiểm soát bằng bảng `RIDE_TRANSITIONS` (`409` nếu nhảy cóc).
   - Thanh toán giả lập đi qua `PENDING → CAPTURED | CANCELLED` (tiền mặt `cash`) hoặc `AUTHORIZED → CAPTURED | REFUNDED` (`demo`). Nếu Payment Service sập đúng lúc `COMPLETED`, Ride Service vẫn hoàn thành chuyến, ghi sự kiện lỗi vào Event Log và bật cờ `paymentSyncPending` để thử lại qua `POST /rides/:id/retry-payment`.

---

## 5. Bảng tra cứu nhanh (dùng khi xem code hoặc bảo vệ)

| Cần tìm chức năng gì? | Mở file | Tìm đến hàm / khu vực |
| :--- | :--- | :--- |
| Tính tuyến OSRM thực tế & nội suy vị trí xe | `routing.js` + `service.js` | `createRouteService`, `interpolateAlongPolyline`, `computeSimulatedDriverPos` |
| Lọc địa điểm hành chính rộng & tra cứu Photon | `places.js` | `isBroadAdministrativeResult`, `createPlaceSearch` |
| Bắt buộc đăng nhập, tìm xe trong 5 km & State Machine chuyến | `services/ride.js` | `handleCreateRide`, `handleRespondRide`, `handleUpdateRideStatus`, `reconcileRideIfNeeded` |
| Gọi HTTP giữa các microservice + ghi Event Log thật | `service.js` | `callInternalService(...)`, `createEventRecord(...)` |
| Duyệt / từ chối / khóa / Online-Offline / delay 5s tài xế | `services/driver.js` | `handleUpdateApprovalStatus`, `handleUpdateAvailability`, `handleUpdateLocation` |
| Đăng ký SĐT 10 số VN / Đăng nhập (`0398476100`, `admin`/`admin`) | `services/user.js` + `auth.js` | `normalizeVietnamPhone`, `handleRegister`, `handleLogin` |
| State Machine thanh toán & đồng bộ lại (`retry-payment`) | `services/payment.js` + `services/ride.js` | `createPaymentRoutes`, `syncPaymentForRideStatus`, `handleRetryPayment` |
| Định tuyến `/api/*`, OSRM `/api/route` & đo latency `/api/health` | `gateway.js` | `apiRoutes`, `proxyApiRequest(...)`, `checkServicesHealth` |
| Ghi file JSON atomic & đồng bộ Neon PostgreSQL | `storage.js` | `createJsonStore` (`save`), `createPostgresStore`, `isSeedUserOutdated` |
| Giao diện đặt xe, bản đồ OSRM, mở đăng nhập & màn hình theo dõi 3s | `public/app.js` | `requestQuote(...)`, `#book.onclick`, `showRideResult(...)`, `startRidePolling()` |
| Giao diện 4 Tab phân quyền, bản đồ Tài xế, Admin Health & Event Log | `public/portal.js` | `syncRoleTabVisibility`, `renderHistoryTab`, `renderDriverTab`, `renderAdminTab` |
