# Tài liệu Backend API và Sơ đồ trình tự — CloudRide

Tài liệu mô tả chi tiết API Gateway (`gateway.js`) và 4 microservice (`user`, `driver`, `payment`, `ride` khởi chạy từ `service.js` và các module trong thư mục `services/`), cùng tầng xác thực (`auth.js`), định tuyến OSRM (`routing.js`), tìm địa điểm (`places.js`) và lưu trữ (`storage.js`).

## 1. Bảng API qua Gateway

Cổng truy cập duy nhất cho trình duyệt là Gateway (`http://localhost:3000`). `Payment Service` chỉ giao tiếp nội bộ với `Ride Service`, không mở trực tiếp qua Gateway (`/api/payments` trả về `404`).

| Phương thức | Đường dẫn | Service xử lý | Dữ liệu gửi (Body / Query / Header) | Phản hồi thành công | Lỗi thường gặp |
|---|---|---|---|---|---|
| `GET` | `/health` | Gateway | — | `200` `{ service: "gateway", status: "ok" }` | — |
| `GET` | `/api/health` | Gateway → 4 services | — | `200` `{ status: "ok", gateway: "ok", checkedAt, services, storage, latencies }` | `503` khi có service lỗi |
| `GET` | `/api/config` | Gateway | — | `200` `{ demoLoginEnabled }` | — |
| `GET` | `/api/places` | Gateway → Photon | `q` (2–160 ký tự); `lat`, `lng` tùy chọn | `200` `{ results: [...] }` (đã lọc bỏ địa danh hành chính rộng) | `400`, `429`, `502/504` |
| `GET` | `/api/places/reverse` | Gateway → Photon | `lat`, `lng` hợp lệ | `200` `{ results: [...] }` | `400`, `429`, `502/504` |
| `GET` | `/api/route` | Gateway → OSRM | `fromLat`, `fromLng`, `toLat`, `toLng` | `200` `{ source, distanceKm, durationMin, coordinates }` | `400` tọa độ sai |
| `POST` | `/api/auth/register` | User → Driver *(nếu tài xế)* | `{ name, phone, password, role, vehicle?, plate? }` (SĐT 10 số chuẩn VN) | `201` `{ token, user, driver? }` (`role`: `customer` \| `driver`) | `400` sai chuẩn SĐT, `403` tự chọn `admin`, `409` trùng SĐT/biển số |
| `POST` | `/api/auth/login` | User Service | `{ phone?, username?, password }` | `200` `{ token, user, driver? }` | `400`, `401` sai thông tin đăng nhập |
| `GET` | `/api/auth/me` | User → Driver | Header `Authorization: Bearer ...` | `200` `{ user, driver }` | `401` thiếu/hết hạn token |
| `GET` | `/api/users/:id` | User Service | Header `Authorization` của chủ tài khoản hoặc quản trị viên | `200` hồ sơ đã loại `passwordHash` | `401` thiếu phiên, `403` thiếu quyền, `404` không thấy |
| `GET` | `/api/drivers`, `/api/drivers/:id` | Driver Service | `?includeAll=1` (chỉ Admin), `?onlineOnly=1` | `200` danh sách hoặc hồ sơ chi tiết | `401/403` non-admin gọi `includeAll=1`, `404` |
| `PATCH` | `/api/drivers/:id/status` | Driver → Ride | Admin token + `{ approvalStatus, note? }` (`approved` \| `rejected` \| `locked` \| `pending`) | `200` hồ sơ tài xế sau cập nhật | `401/403`, `404`, `409` đang chạy chuyến `IN_PROGRESS` |
| `PATCH` | `/api/drivers/:id/availability` | Driver → Ride | Driver (chính chủ đã `approved`) / Admin + `{ isOnline: boolean }` | `200` hồ sơ tài xế kèm trạng thái Online/Offline | `401/403`, `409` không thể Offline khi đang có chuyến bận |
| `POST` | `/api/drivers/:id/presence` | Driver Service | Token của chính tài xế và `{ tabId, active }` | `200` `{ active }` | `400` dữ liệu sai, `401` thiếu token, `403` sai vai trò hoặc tài xế |
| `POST` | `/api/drivers/:id/resubmit` | Driver Service | Driver token (chính chủ) + `{ vehicle?, plate?, note? }` | `200` hồ sơ chuyển lại `pending` | `400` chỉ nộp lại khi `rejected`, `403`, `409` trùng biển số |
| `PATCH` | `/api/drivers/:id/location` | Driver Service | Driver (chính chủ đã `approved`) / Admin + `{ lat, lng }` | `200` hồ sơ kèm tọa độ mới & `locationCooldownUntil` (`5s`) | `400` tọa độ sai, `403` chưa duyệt hoặc bị khóa |
| `POST` | `/api/quote` | Ride → Driver, OSRM | `{ pickup: {lat,lng}, destination: {lat,lng} }` | `200` `{ distanceKm, durationMin, fare, geometry, routeSource, serviceable, unserviceableReason, demoSpawnWillTrigger }` | `400` tọa độ sai hoặc hai điểm trùng nhau |
| `POST` | `/api/rides` | Ride → User, Driver, Payment | Bearer token `customer` + `{ pickup, destination, method, pickupAddress?, destinationAddress?, expectedFare? }` (`cash` \| `demo`) | `200` `{ ...ride, payment, offeredDriver }` (`status: "SEARCHING"`) | `401` thiếu token, `403` khác role `customer` hoặc giả `userId`, `400` > `50 km`, `503 NO_NEARBY_DRIVER` không có tài xế |
| `POST` | `/api/rides/:id/respond` | Ride → Driver | Driver (`approved` + `isOnline`) / Admin + `{ action: "accept" \| "reject" }` | `200` chuyến sau xử lý (`ASSIGNED` nếu accept; giữ `SEARCHING` hoặc `CANCELLED` nếu reject hết) | `403`, `409` đã có người nhận trước / bận / hết hạn, `429` chưa hết cooldown đổi vị trí `5s` |
| `GET` | `/api/rides`, `/api/rides/:id` | Ride → Driver | Bearer token bắt buộc + `?userId=<id>` hoặc `?driverId=<id>` | `200` danh sách/chi tiết kèm `driver`, `simulatedDriverPos` | `400` thiếu tham số, `401` thiếu token, `403` IDOR, `404` |
| `PATCH` | `/api/rides/:id/status` | Ride → Driver, Payment | Bearer token + `{ status, reason? }` (`ARRIVED` \| `IN_PROGRESS` \| `COMPLETED` \| `CANCELLED`) | `200` chuyến mới; `COMPLETED` chốt `CAPTURED`; hủy `AUTHORIZED` chuyển `REFUNDED` | `401/403` (khách không được hủy lúc `IN_PROGRESS`), `409` nhảy cóc |
| `POST` | `/api/rides/:id/retry-payment` | Ride → Payment | Driver được gán hoặc Admin token | `200` chuyến sau khi đồng bộ thanh toán thành công | `401/403`, `409` chuyến chưa kết thúc, `503` Payment Service vẫn lỗi |
| `GET` | `/api/admin/rides` | Ride → Driver | Admin Bearer token | `200` danh sách chuyến gần nhất kèm mảng `events` (`x-request-id`, `durationMs`) | `401/403` non-admin |

## 2. Quy tắc nghiệp vụ, State Machine và Bảo mật

- **Bảo mật nội bộ và phân quyền (`auth.js`, `gateway.js`, `service.js`):**
  - Mọi yêu cầu từ Gateway tới 4 service nội bộ đính kèm `x-internal-token` (`INTERNAL_TOKEN`), `x-via-gateway: 1` và `x-request-id`. Gọi trực tiếp vào cổng dịch vụ nội bộ thiếu token bị từ chối `403`; tuyến `POST /drivers` chỉ cho phép Admin gọi qua Gateway (hoặc từ `User Service` khi đăng ký tài xế).
  - Tách riêng `AUTH_SECRET` cho Bearer Token người dùng (HMAC-SHA256) và `INTERNAL_TOKEN` cho kênh nội bộ. Mật khẩu băm bằng `scryptSync` kèm muối ngẫu nhiên (`salt`). Tài khoản quản trị mặc định `admin` / `admin` đọc qua `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
  - Chỉ quản trị viên nhận tọa độ và biển số trong danh sách tài xế. Tài xế được đọc chi tiết hồ sơ của mình qua `GET /api/drivers/:id`.
  - Trong một phút, mỗi IP được gửi tối đa 10 yêu cầu đăng ký, 30 yêu cầu báo giá, 60 lượt tra cứu địa điểm và tuyến đường cộng lại, cùng 100 yêu cầu đăng nhập. Riêng mỗi tài khoản có hạn mức 20 lượt đăng nhập sau khi chuẩn hóa số điện thoại. Các hạn mức độc lập và trả `429` khi vượt.
  - Khi chạy trực tiếp, Gateway lấy IP từ kết nối. Trên Heroku, Gateway dùng IP ở cuối danh sách do [Heroku Router](https://devcenter.heroku.com/articles/http-routing#heroku-headers) bổ sung để đếm lượt. User chỉ nhận IP qua kênh nội bộ đã xác thực. IP không quyết định quyền truy cập.
  - Bắt buộc đăng nhập đối với toàn bộ thao tác đặt, xem và hủy chuyến đi (`401` khi thiếu token, `403` khi sai vai trò hoặc xem/hủy chéo).
- **Tính giá OSRM và điều phối Broadcast ở máy chủ:**
  - `POST /api/quote` và `POST /api/rides` gọi `routing.js` (OSRM) để lấy quãng đường và lộ trình đường phố thực tế (có fallback `max(0.5, Haversine × 1.25)` khi OSRM lỗi hoặc `DISABLE_OSRM=1`). Công thức giá: `12.000đ + 7.000đ/km` (làm tròn lên bội số `1.000đ`, tối thiểu `16.000đ`); mọi trường `price`/`fare` gửi từ client đều bị bỏ qua.
  - Ride tìm tài xế rảnh cách điểm đón tối đa `5 km` (`MAX_DRIVER_MATCH_RADIUS_KM=5`) cho chuyến dài tối đa `50 km` (`MAX_RIDE_DISTANCE_KM=50`). Mặc định `DEMO_SPAWN=0` nên hệ thống không tự chuyển vị trí xe. `nearbyDriverCount` cho biết số tài xế phù hợp khi báo giá và khi xem chi tiết chuyến đang tìm xe.
  - Mỗi tab tài xế gửi `active: true` khi mở và mỗi 15 giây, gửi `active: false` khi rời trang hoặc đăng xuất. Thời hạn mặc định là 75 giây kể từ tín hiệu cuối. API chỉ trả `isOnline: true` khi tài xế đã được duyệt, bật nhận chuyến và còn ít nhất một tab kết nối.
  - Gửi lời mời dạng **Broadcast** (ai nhận trước được trước, khóa tranh chấp bằng `inFlightRideUpdates` và trả `409` cho tài xế đến sau), kèm lazy timeout mặc định `45 giây` (`OFFER_TIMEOUT_MS=45000`) và delay `5 giây` sau khi tài xế đổi vị trí (`429`).
- **Hai State Machine & Eventual Consistency:**
  - **Chuyến đi (`RIDE_TRANSITIONS`):** `SEARCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED`; cho phép `CANCELLED` từ các bước mở (ở `IN_PROGRESS` chỉ tài xế được gán hoặc Admin hủy sự cố kèm lý do). Nhảy cóc trạng thái bị chặn `409`.
  - **Thanh toán (`PAYMENT_TRANSITIONS`):** `cash` đi `PENDING → CAPTURED` (khi `COMPLETED`) hoặc `PENDING → CANCELLED` (khi `CANCELLED`); `demo` đi `AUTHORIZED → CAPTURED` (khi `COMPLETED`) hoặc `AUTHORIZED → REFUNDED` (khi `CANCELLED`). Các lời gọi lặp cùng trạng thái đích trả `200` (idempotent). Nếu Payment Service lỗi đúng lúc `COMPLETED`, Ride Service vẫn lưu `COMPLETED`, giữ `paymentSyncPending = true` và cho phép thử lại qua `POST /api/rides/:id/retry-payment`.
- **Tầng lưu trữ kép (`storage.js`):**
  - Cục bộ và Docker Compose lưu JSON trong `DATA_DIR` bằng cơ chế ghi an toàn nguyên tử (`.tmp` → `renameSync`).
  - Khi có `DATABASE_URL`, kết nối Neon PostgreSQL qua TLS (`rejectUnauthorized: true`), tạo bảng `cloudride_<service>` cùng 4 `UNIQUE INDEX` (`phone`, `username`, `plate`, `rideId`), tự đồng bộ lại 14 tài khoản mẫu (3 khách, 10 tài xế và 1 quản trị viên) khi khởi động mà không ảnh hưởng dữ liệu người dùng khác, và bật chốt an toàn `REQUIRE_POSTGRES=1` / `DYNO`.

## 3. Sơ đồ trình tự luồng đặt xe (`POST /api/rides`)

```mermaid
sequenceDiagram
  autonumber
  actor U as Người dùng (Browser)
  participant G as Gateway (:3000)
  participant US as User Service (:3001)
  participant RS as Ride Service (:3004)
  participant DS as Driver Service (:3002)
  participant PS as Payment Service (:3003)

  Note over U,G: Bắt buộc đăng nhập ngay khi mở ứng dụng (Login Gate)
  U->>G: POST /api/auth/login { phone, password }
  G->>US: POST /auth/login (+ x-internal-token)
  US-->>G: 200 { token, user }
  G-->>U: 200 OK (lưu Bearer Token & mở giao diện theo vai trò)

  U->>G: POST /api/quote { pickup, destination }
  G->>RS: POST /quote (+ x-internal-token)
  RS-->>G: 200 { distanceKm, durationMin, fare, geometry, serviceable }
  G-->>U: 200 OK (vẽ tuyến đường OSRM và hiện giá dự kiến)

  U->>G: POST /api/rides (+ Bearer token) { pickup, destination, method }
  G->>RS: POST /rides (+ x-internal-token, x-request-id)
  RS->>US: GET /users/:userId (+ x-internal-token)
  US-->>RS: 200 { id, name, role: "customer", ... }
  RS->>DS: GET /drivers?onlineOnly=1 (+ x-internal-token)
  DS-->>RS: 200 [danh sách tài xế approved & Online]
  Note over RS: Tính tuyến OSRM & giá ở server, lọc bán kính 5 km
  RS->>PS: POST /payments { rideId, amount, method } (+ x-internal-token)
  PS-->>RS: 200 { id, status: "PENDING" | "AUTHORIZED" }
  Note over RS: Lưu chuyến (status: "SEARCHING", offerExpiresAt +45s)
  RS-->>G: 200 { ...ride, payment, offeredDriver }
  G-->>U: 200 OK (hiển thị Màn hình theo dõi chuyến đi)
```

> **Ghi chú phạm vi:** Vị trí xe di chuyển dọc polyline là mô phỏng trên máy chủ theo `SIM_SPEED_MULTIPLIER`, và thanh toán `demo` (`AUTHORIZED`/`CAPTURED`/`REFUNDED`) chỉ phục vụ trình diễn kiến trúc microservices, không phát sinh giao dịch tài chính thực tế.
