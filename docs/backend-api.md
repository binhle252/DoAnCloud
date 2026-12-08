# Tài liệu Backend API & Sơ đồ trình tự — CloudRide

Tài liệu tóm tắt phần API Gateway và 4 microservice (`user`, `driver`, `payment`, `ride`) phục vụ báo cáo nhóm và kiểm chứng hệ thống.

## 1. Bảng API qua Gateway

Cổng truy cập duy nhất cho trình duyệt là Gateway (`http://localhost:3000`). `Payment Service` chỉ giao tiếp nội bộ với `Ride Service`, không mở trực tiếp qua Gateway (`/api/payments` trả về `404`).

| Phương thức | Đường dẫn | Service xử lý | Dữ liệu gửi (Body / Query) | Phản hồi thành công (`200`) | Lỗi thường gặp |
|---|---|---|---|---|---|
| `GET` | `/health` | Gateway | — | `{ service: "gateway", status: "ok" }` | — |
| `GET` | `/api/health` | Gateway → 4 services | — | `{ status: "ok", gateway: "ok", services: { user, driver, payment, ride } }` | `503` khi có service chưa sẵn sàng |
| `GET` | `/api/places` | Gateway → Photon | `q` từ 2–160 ký tự; `lat`, `lng` ưu tiên tùy chọn | `{ results: [{name,address,label,lat,lng}] }` | `400` đầu vào sai, `429` quá nhiều lượt tra cứu, `502/504` nguồn gián đoạn |
| `GET` | `/api/places/reverse` | Gateway → Photon | `lat`, `lng` hợp lệ | `{ results: [...] }`, có thể trống; kết quả có mức gần đúng | `400` tọa độ sai, `429` hàng đợi đầy, `502/504` nguồn gián đoạn |
| `POST` | `/api/users` | User Service | `{ "name": "An" }` | `{ id, name }` | `400` nếu tên rỗng, quá 80 ký tự hoặc JSON sai |
| `GET` | `/api/users/:id` | User Service | — | `{ id, name }` | `404` (`Không tìm thấy người dùng`) |
| `GET` | `/api/drivers` | Driver Service | — | Danh sách tài xế mẫu `[ { id, name, vehicle, plate, lat, lng } ]` | — |
| `GET` | `/api/drivers/:id` | Driver Service | — | `{ id, name, vehicle, plate, lat, lng }` | `404` (`Không tìm thấy tài xế`) |
| `POST` | `/api/quote` | Ride Service | `{ pickup: {lat,lng}, destination: {lat,lng} }` | `{ distanceKm, fare }` | `400` nếu tọa độ sai hoặc điểm đón trùng điểm đến |
| `POST` | `/api/rides` | Ride → User, Driver, Payment | `{ userId, pickup, destination, method }` (`cash` \| `demo`) | `{ id, userId, pickup, destination, driverId, distanceKm, fare, status: "driver_assigned", createdAt, payment, driver }` | `400` (dữ liệu sai), `404` (user không tồn tại), `503` (service nội bộ lỗi) |
| `GET` | `/api/rides` | Ride → Driver | Bắt buộc `?userId=<id>` | Danh sách chuyến xe của user đó (mới nhất trước), kèm `driver` | `400` nếu thiếu `userId`, `503` nếu Driver Service lỗi |
| `GET` | `/api/rides/:id` | Ride → Driver | — | Chi tiết chuyến xe kèm `payment` và `driver` | `404` (`Không tìm thấy chuyến đi`) |

## 2. Quy tắc nghiệp vụ chính

- **Tra địa điểm:** Hai route địa điểm chỉ nhận GET (`405` với phương thức khác). Photon miễn phí không cần API key; dùng chung giới hạn một lượt gọi nguồn mỗi giây và cache tại Gateway. Tra ngược mở rộng 100 m → 1 km → khu vực 5 km khi thiếu dữ liệu, không đổi tọa độ ghim. Không lưu địa chỉ vào bản ghi chuyến ở backend; frontend giữ nhãn để trình bày và khôi phục cục bộ.

- **Khoảng cách ước tính:** `max(0.5, đường_chim_bay_Haversine(pickup, destination) * 1.25)` (làm tròn 2 chữ số thập phân).
- **Công thức giá:** `12.000đ + 7.000đ/km`, làm tròn lên bội số `1.000đ`.
- **Gán tài xế:** Chọn tài xế có khoảng cách Haversine tới `pickup` nhỏ nhất.
- **Trạng thái thanh toán:**
  - `method = "cash"` → `payment.status = "pay_on_arrival"` (trả sau khi hoàn thành).
  - `method = "demo"` → `payment.status = "paid"` (đã thanh toán giả lập).
- **Tính toàn vẹn khi đặt xe:** `Ride Service` chỉ lưu chuyến vào `ride.json` sau khi đã xác thực `User`, lấy `Driver` và tạo bản ghi `Payment` thành công.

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
  G->>RS: POST /quote
  RS-->>G: { distanceKm, fare }
  G-->>U: 200 OK (hiển thị giá dự kiến)

  U->>G: POST /api/users { name }
  G->>US: POST /users
  US-->>G: { id: userId, name }
  G-->>U: 200 OK

  U->>G: POST /api/rides { userId, pickup, destination, method }
  G->>RS: POST /rides

  RS->>US: GET /users/:userId
  alt Người dùng không tồn tại
    US-->>RS: 404 Không tìm thấy người dùng
    RS-->>G: 404
    G-->>U: 404 { error }
  else Người dùng hợp lệ
    US-->>RS: 200 { id, name }
    RS->>DS: GET /drivers
    DS-->>RS: 200 [danh sách tài xế]
    Note over RS: Chọn tài xế gần điểm đón nhất & tính giá khớp /quote
    RS->>PS: POST /payments { rideId, amount, method }
    PS-->>RS: 200 { id, status: "paid" | "pay_on_arrival" }
    Note over RS: Lưu chuyến vào ride.json (status: "driver_assigned")
    RS-->>G: 200 { ...ride, payment, driver }
    G-->>U: 200 OK (hiển thị tài xế & trạng thái chuyến)
  end
```
