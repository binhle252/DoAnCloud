# Tài liệu Backend API và Sơ đồ trình tự — CloudRide

Tài liệu mô tả chi tiết API Gateway (`gateway.js`) và 4 microservice (`user`, `driver`, `payment`, `ride` trong `service.js`) cùng tầng xác thực (`auth.js`) và lưu trữ (`storage.js`).

## 1. Bảng API qua Gateway

Cổng truy cập duy nhất cho trình duyệt là Gateway (`http://localhost:3000`). `Payment Service` chỉ giao tiếp nội bộ với `Ride Service`, không mở trực tiếp qua Gateway (`/api/payments` trả về `404`).

| Phương thức | Đường dẫn | Service xử lý | Dữ liệu gửi (Body / Query / Header) | Phản hồi thành công | Lỗi thường gặp |
|---|---|---|---|---|---|
| `GET` | `/health` | Gateway | — | `200` `{ service: "gateway", status: "ok" }` | — |
| `GET` | `/api/health` | Gateway → 4 services | — | `200` `{ status: "ok", gateway: "ok", services, storage }` | `503` khi có service lỗi |
| `GET` | `/api/config` | Gateway | — | `200` `{ demoLoginEnabled }` | — |
| `GET` | `/api/places` | Gateway → Photon | `q` (2–160 ký tự); `lat`, `lng` tùy chọn | `200` `{ results: [...] }` | `400`, `429`, `502/504` |
| `GET` | `/api/places/reverse` | Gateway → Photon | `lat`, `lng` hợp lệ | `200` `{ results: [...] }` | `400`, `429`, `502/504` |
| `POST` | `/api/auth/register` | User → Driver *(nếu tài xế)* | `{ name, phone, password, role, vehicle?, plate? }` | `201` `{ token, user, driver? }` (`role`: `customer` \| `driver`) | `400`, `403` tự chọn `admin`, `409` trùng SĐT/biển số |
| `POST` | `/api/auth/login` | User Service | `{ phone?, username?, password }` | `200` `{ token, user, driver? }` | `400`, `401` sai thông tin đăng nhập |
| `GET` | `/api/auth/me` | User → Driver | Header `Authorization: Bearer ...` | `200` `{ user, driver }` | `401` thiếu/hết hạn token |
| `POST` | `/api/users` | User Service | `{ "name": "An" }` | `200` `{ id, name, role: "guest" }` | `400` tên rỗng, quá 80 ký tự hoặc có ký tự điều khiển |
| `GET` | `/api/users/:id` | User Service | Header `Authorization` (nếu tra hồ sơ có tài khoản) | `200` hồ sơ (ẩn `phone`, `passwordHash`, `driverId` nếu thiếu token) | `403` xem hồ sơ người khác, `404` không thấy |
| `GET` | `/api/drivers` | Driver Service | `?includeAll=1` (chỉ Admin) | `200` danh sách tài xế `approved`, hoặc tất cả nếu Admin gọi | `401/403` non-admin gọi `includeAll=1` |
| `GET` | `/api/drivers/:id` | Driver Service | — | `200` `{ id, name, vehicle, plate, lat, lng, approvalStatus, ... }` | `404` không tìm thấy tài xế |
| `PATCH` | `/api/drivers/:id/status` | Driver → Ride | Admin token + `{ approvalStatus, note? }` (`approved` \| `rejected` \| `locked` \| `pending`) | `200` hồ sơ tài xế sau cập nhật | `401/403` không phải Admin, `404`, `409` tài xế đang chạy chuyến `in_progress` |
| `POST` | `/api/drivers/:id/resubmit` | Driver Service | Driver token (chủ sở hữu) + `{ vehicle?, plate?, note? }` | `200` hồ sơ chuyển lại `pending` | `400` chỉ nộp lại khi đang `rejected`, `403`, `409` trùng biển số |
| `PATCH` | `/api/drivers/:id/location` | Driver Service | Driver (chính chủ đã `approved`) / Admin + `{ lat, lng }` | `200` hồ sơ tài xế kèm tọa độ mới | `400` tọa độ sai, `403` chưa duyệt hoặc bị khóa |
| `POST` | `/api/quote` | Ride Service | `{ pickup: {lat,lng}, destination: {lat,lng} }` | `200` `{ distanceKm, fare }` | `400` tọa độ sai hoặc hai điểm trùng nhau |
| `POST` | `/api/rides` | Ride → User, Driver, Payment | `{ userId, pickup, destination, method }` (`cash` \| `demo`) | `200` `{ ...ride, payment, driver }` (`status: "driver_assigned"`) | `400`, `403` tạo hộ tài khoản khác khi có token, `404`, `503` không có tài xế rảnh `approved` |
| `GET` | `/api/rides` | Ride → User, Driver | `?userId=<id>` hoặc `?driverId=<id>` + Bearer token (nếu là tài khoản đã đăng ký) | `200` danh sách chuyến (mới nhất trước) kèm `driver` | `400` thiếu tham số, `401` thiếu token cho tài khoản đăng ký, `403` IDOR |
| `GET` | `/api/rides/:id` | Ride → User, Driver | Bearer token (bắt buộc nếu chuyến thuộc tài khoản đã đăng ký) | `200` chi tiết chuyến kèm `payment` và `driver` | `401`, `403` IDOR, `404` |
| `PATCH` | `/api/rides/:id/status` | Ride → Driver, Payment | Bearer token + `{ status }` (`in_progress` \| `completed` \| `cancelled`) | `200` chuyến mới; `completed` chốt `cash` thành `paid`; hủy `demo` chuyển `refunded` | `400` nhảy cóc hoặc hủy lúc `in_progress`, `401/403`, `409` tài xế đang chạy chuyến khác |

## 2. Quy tắc nghiệp vụ và bảo mật

- **Bảo mật nội bộ và phân quyền (`auth.js`, `gateway.js`, `service.js`):**
  - Mọi yêu cầu từ Gateway tới 4 service nội bộ đính kèm `x-internal-token` (`INTERNAL_TOKEN`) và `x-via-gateway: 1`. Gọi trực tiếp vào cổng dịch vụ nội bộ thiếu token bị từ chối `403`; tuyến `POST /drivers` chỉ cho phép Admin gọi qua Gateway (hoặc từ `User Service` khi đăng ký tài xế).
  - Tách riêng `AUTH_SECRET` cho Bearer Token người dùng (HMAC-SHA256) và `INTERNAL_TOKEN` cho kênh nội bộ. Mật khẩu băm bằng `scryptSync` kèm muối ngẫu nhiên (`salt`). Tài khoản quản trị mặc định `admin` / `admin` đọc qua `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
- **Tính giá và chọn tài xế ở máy chủ:**
  - `POST /api/quote` và `POST /api/rides` luôn tính quãng đường `max(0.5, Haversine(pickup, destination) * 1.25)` và giá `12.000đ + 7.000đ/km` (làm tròn lên bội số `1.000đ`, tối thiểu `16.000đ`) tại máy chủ; mọi trường `price`/`fare` gửi từ client đều bị bỏ qua.
  - Khi gán tài xế, hệ thống lọc tài xế đang `approved`, chặn tài khoản tự nhận chuyến do chính mình đặt (`userId`), ưu tiên tài xế đang rảnh (không có chuyến `driver_assigned` hoặc `in_progress`) và chọn tài xế có tọa độ mô phỏng gần điểm đón nhất.
- **Vòng đời chuyến và thanh toán giả lập:**
  - Chuyến mới tạo có `status = "driver_assigned"`. Không được nhảy cóc trực tiếp lên `completed`, không được hủy khi đang `in_progress`, và mỗi tài xế chỉ được chạy tối đa 1 chuyến `in_progress` tại một thời điểm (chống tranh chấp bằng khóa `inFlightRideUpdates`).
  - Phương thức `cash` khởi tạo `pay_on_arrival` và chuyển sang `paid` khi tài xế hoàn thành chuyến (`completed`). Phương thức `demo` khởi tạo `paid` giả lập và tự động chuyển thành `refunded` (hoàn tiền giả lập) khi chuyến bị hủy hợp lệ ở trạng thái `driver_assigned`. Không có giao dịch tiền thật.
- **Tầng lưu trữ kép (`storage.js`):**
  - Cục bộ và Docker Compose lưu JSON trong `DATA_DIR` bằng cơ chế ghi an toàn nguyên tử (`.tmp` → `renameSync`).
  - Khi có `DATABASE_URL`, kết nối Neon PostgreSQL qua TLS (`rejectUnauthorized: true`), tạo bảng `cloudride_<service>` cùng 4 `UNIQUE INDEX` (`phone`, `username`, `plate`, `rideId`), và bật chốt an toàn `REQUIRE_POSTGRES=1` / `DYNO` tránh rơi nhầm về JSON tạm.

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

  U->>G: POST /api/quote { pickup, destination }
  G->>RS: POST /quote (+ x-internal-token)
  RS-->>G: 200 { distanceKm, fare }
  G-->>U: 200 OK (hiển thị giá ước tính)

  U->>G: POST /api/users { name } (hoặc dùng token đã đăng nhập)
  G->>US: POST /users (+ x-internal-token)
  US-->>G: 200 { id: userId, name }
  G-->>U: 200 OK

  U->>G: POST /api/rides { userId, pickup, destination, method }
  G->>RS: POST /rides (+ x-internal-token)

  RS->>US: GET /users/:userId (+ x-internal-token)
  alt Người dùng không tồn tại
    US-->>RS: 404 Không tìm thấy người dùng
    RS-->>G: 404
    G-->>U: 404 { error }
  else Người dùng hợp lệ
    US-->>RS: 200 { id, name, ... }
    RS->>DS: GET /drivers (+ x-internal-token)
    DS-->>RS: 200 [danh sách tài xế approved]
    Note over RS: Chặn tự đặt chuyến mình, ưu tiên tài xế rảnh gần nhất & tính giá ở server
    RS->>PS: POST /payments { rideId, amount, method } (+ x-internal-token)
    PS-->>RS: 200 { id, status: "paid" | "pay_on_arrival" }
    Note over RS: Lưu chuyến (status: "driver_assigned")
    RS-->>G: 200 { ...ride, payment, driver }
    G-->>U: 200 OK (hiển thị tài xế & trạng thái chuyến)
  end
```

> **Ghi chú phạm vi:** Vị trí tài xế là tọa độ mô phỏng và thanh toán `demo` / hoàn tiền `refunded` chỉ phục vụ trình diễn kiến trúc microservices, không phát sinh giao dịch tài chính thực tế.
