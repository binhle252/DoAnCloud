# Hướng dẫn đọc code CloudRide cho người mới

Tài liệu này giúp sinh viên nắm kiến thức cơ bản về HTML/CSS/JavaScript/HTTP có thể đọc hiểu toàn bộ mã nguồn dự án **CloudRide** trong khoảng **15 phút**.

---

## 1. Tổng quan trong 30 giây

CloudRide là ứng dụng đặt xe kiến trúc **Microservices**, viết bằng **Node.js thuần** (không dùng Express hay React nên không có cấu trúc phức tạp). Hệ thống gồm **5 chương trình chạy song song**:

1. **API Gateway (`gateway.js`, cổng 3000):** Cổng duy nhất nhận yêu cầu từ trình duyệt.
2. **User Service (`service.js`, cổng 3001):** Đăng ký, đăng nhập, quản lý tài khoản và xác thực Token.
3. **Driver Service (`service.js`, cổng 3002):** Quản lý tài xế, duyệt/từ chối/khóa tài xế (Admin), nộp lại hồ sơ và cập nhật tọa độ mô phỏng.
4. **Payment Service (`service.js`, cổng 3003):** Tạo, chốt và hoàn tiền giả lập hóa đơn thanh toán (`cash` hoặc `demo`).
5. **Ride Service (`service.js`, cổng 3004):** Tính giá cước phía máy chủ, tìm tài xế rảnh gần nhất, tạo chuyến và quản lý vòng đời chuyến đi.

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
                     | Gọi API: /api/...
                     v
+--------------------+-----------------------------+
| API Gateway (gateway.js - cổng 3000)             |
|   - Phục vụ file web trong thư mục public/       |
|   - Gắn x-internal-token & x-via-gateway nội bộ  |
|   - Chuyển tiếp /api/* đúng microservice         |
+--+-----------+-----------+-----------+-----------+
   |           |           |           |
   v           v           v           v
+------+   +--------+  +--------+  +-------+
| user |   | driver |  |payment |  | ride  |  <-- Đều chạy từ 1 file: service.js
| 3001 |   |  3002  |  |  3003  |  | 3004  |      (khác nhau biến `SERVICE`)
+--+---+   +---+----+  +---+----+  +---+---+
   |           |           |           |
   +-----------+-----+-----+-----------+
                     | Đọc / ghi dữ liệu
                     v
+--------------------+-----------------------------+
| Lớp lưu trữ dữ liệu (storage.js)                 |
|   - Có DATABASE_URL -> PostgreSQL (Neon TLS)     |
|   - Không có        -> File data/*.json (atomic) |
+--------------------------------------------------+
```

---

## 3. Lộ trình đọc code từ dễ đến khó (8 bước)

Bạn nên mở các file đúng theo thứ tự dưới đây để hiểu từ tổng quan tới chi tiết:

| Thứ tự | Mở file | Làm gì? | Điểm nên xem trước |
| :---: | :--- | :--- | :--- |
| 1 | `boot.js` | Khởi động 1 dịch vụ trên Docker hoặc Heroku dựa vào biến môi trường `SERVICE` | Vài dòng `if / else if` ngắn gọn |
| 2 | `start.js` | Chạy thử cả 5 chương trình cùng lúc ở máy cá nhân bằng `npm start` | Biến `ports` và vòng lặp `spawn(...)` |
| 3 | `auth.js` | Băm mật khẩu và tạo/kiểm tra Token đăng nhập (`AUTH_SECRET`) | 5 hàm ngắn: `hashPassword`, `verifyPassword`, `signToken`, `verifyToken`, `publicUser` |
| 4 | `gateway.js` | Nhận mọi request từ trình duyệt và chuyển tiếp về đúng microservice | `apiRoutes`, `proxyApiRequest`, `checkServicesHealth` |
| 5 | `storage.js` | Lưu trữ dữ liệu (tự chọn file JSON atomic hoặc PostgreSQL Neon kèm `UNIQUE INDEX`) | `createJsonStore`, `createPostgresStore`, `createStore` |
| 6 | `service.js` | Toàn bộ nghiệp vụ của 4 Microservice | 4 hàm định tuyến rõ ràng: `handleUserRoutes`, `handleDriverRoutes`, `handlePaymentRoutes`, `handleRideRoutes` |
| 7 | `places.js` | Tìm địa chỉ theo tên và đổi tọa độ bản đồ ra tên đường qua Photon | `normalizePlaces`, `createPlaceSearch`, `fetchFromGeocoder` |
| 8 | `public/index.html` → `public/portal.js` → `public/app.js` | Giao diện web 4 Tab, Đăng nhập (ẩn tab Quản trị mặc định), Bản đồ và Đặt xe | Xem comment đánh số ở đầu mỗi file |

---

## 4. Giải thích 6 khái niệm kỹ thuật dễ gặp trong code

1. **Tại sao 4 microservice lại viết chung trong 1 file `service.js`?**
   - Trong `service.js`, biến `serviceName = process.argv[2]` cho biết tiến trình hiện tại là `'user'`, `'driver'`, `'payment'` hay `'ride'`.
   - Khi chạy thành 4 tiến trình hoặc 4 container Docker / 4 app Heroku khác nhau, mỗi tiến trình chạy độc lập trên cổng riêng và kết nối bảng/file dữ liệu riêng, đồng thời dùng chung các hàm tiện ích nên code gọn và dễ đọc.

2. **Phân biệt `x-internal-token` (`INTERNAL_TOKEN`) và `Bearer token` (`AUTH_SECRET`):**
   - `x-internal-token`: Là khóa nội bộ giữa `gateway.js` và 4 service, giúp ngăn người ngoài gọi thẳng vào cổng `3001–3004` hoặc URL Heroku nội bộ bỏ qua Gateway (`403`).
   - `Authorization: Bearer <token>`: Là token đăng nhập của người dùng (Khách hàng, Tài xế, Admin) do `auth.js` ký HMAC-SHA256 bằng khóa riêng `AUTH_SECRET`.

3. **Tại sao phải băm mật khẩu với `scryptSync` và `salt`?**
   - Không bao giờ lưu mật khẩu thô (`"123456"` hoặc `"admin"`) trong database.
   - Mỗi người dùng có một chuỗi ngẫu nhiên gọi là `salt`, ghép cùng mật khẩu rồi băm thành `<salt>:<chuoi_bam_hex>` nên hai người dùng trùng mật khẩu vẫn có chuỗi băm khác nhau.

4. **Tại sao `storage.js` có 2 chế độ (JSON và PostgreSQL) và ghi qua file `.tmp`?**
   - Khi chạy Docker Compose (4 volume `/data`) hoặc máy cá nhân (không có `DATABASE_URL`), dữ liệu lưu thành file `data/<service>.json`. Khi ghi, code ghi ra file `.tmp` trước rồi mới đổi tên (`renameSync`) để nếu container bị tắt đột ngột thì file JSON chính không bị hỏng.
   - Khi deploy lên Heroku + Neon Cloud (có `DATABASE_URL` và khóa `REQUIRE_POSTGRES=1` / `DYNO`), hệ thống lưu vào 4 bảng PostgreSQL (`cloudride_user`, `cloudride_driver`, `cloudride_payment`, `cloudride_ride`) kèm `UNIQUE INDEX` chống trùng dữ liệu.

5. **Phân quyền 3 vai trò (RBAC) và chống IDOR được kiểm tra ở đâu?**
   - Trong `service.js`, hàm `requireAuth(req, allowedRoles)` giải mã token và chặn: `401` nếu chưa đăng nhập, `403` nếu sai vai trò hoặc truy cập chéo dữ liệu người khác (IDOR).
   - Trên giao diện (`public/portal.js`), hàm `syncAdminTabVisibility()` chỉ hiện tab **Quản trị** khi `role === 'admin'` (mặc định tài khoản mẫu là `admin` / `admin`), đăng xuất sẽ ẩn tab và quay về tab **Đặt xe**.

6. **Vòng đời một chuyến đi và thanh toán giả lập:**
   - Khi đặt xe (`POST /rides`): `status = 'driver_assigned'`. Nếu chọn tiền mặt (`cash`), thanh toán ở trạng thái `pay_on_arrival`; nếu chọn trực tuyến giả lập (`demo`), thanh toán là `paid`.
   - Khi tài xế bắt đầu chạy (`in_progress`) rồi hoàn thành (`completed`), Ride Service tự gọi Payment Service chuyển hóa đơn `cash` từ `pay_on_arrival` sang `paid`. Nếu chuyến `demo` bị hủy hợp lệ trước khi chạy, hóa đơn chuyển sang `refunded` (hoàn tiền giả lập).

---

## 5. Bảng tra cứu nhanh (dùng khi xem code hoặc bảo vệ)

| Cần tìm chức năng gì? | Mở file | Tìm đến hàm / khu vực |
| :--- | :--- | :--- |
| Công thức tính quãng đường & giá cước (`12.000đ + 7.000đ/km`) | `service.js` | `calculateDistanceKm(...)`, `calculateQuote(...)` |
| Chọn tài xế rảnh gần nhất & chặn tự đặt chuyến của mình | `service.js` | `handleRideRoutes` (mục `POST /rides`) |
| Gọi HTTP giữa các microservice nội bộ | `service.js` | `callInternalService(...)` |
| Duyệt / từ chối / khóa / nộp lại hồ sơ tài xế | `service.js` | `handleDriverRoutes` (`PATCH /drivers/:id/status`, `POST /drivers/:id/resubmit`) |
| Đăng ký / Đăng nhập (`admin`/`admin`) / Lấy lại phiên | `service.js` + `auth.js` | `handleUserRoutes` (`/auth/register`, `/auth/login`, `/auth/me`), `createUserAuthToken(...)` |
| Bắt đầu / Hoàn thành / Hủy chuyến & tự chốt/hoàn tiền | `service.js` | `handleRideRoutes` (mục `PATCH /rides/:id/status`) |
| Định tuyến `/api/*` từ Gateway vào Microservice | `gateway.js` | `apiRoutes`, `proxyApiRequest(...)` |
| Ghi file JSON nguyên tử (atomic) & kết nối Neon PostgreSQL | `storage.js` | `createJsonStore` (`save`), `createPostgresStore` |
| Gợi ý tìm kiếm địa điểm Photon & đổi tọa độ ra địa chỉ | `places.js` | `createPlaceSearch`, `fetchFromGeocoder(...)` |
| Giao diện đặt xe, chọn điểm, bản đồ & biên nhận chuyến | `public/app.js` | `setMapSelectionMode(...)`, `selectTripPoint(...)`, `requestQuote(...)`, `showRideResult(...)` |
| Giao diện 4 Tab, ẩn tab Quản trị, Lịch sử 5 giây, Tài xế, Admin | `public/portal.js` | `callPortalApi(...)`, `syncAdminTabVisibility`, `renderHistoryTab`, `renderDriverTab`, `renderAdminTab`, `startAutoPolling` |
