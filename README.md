# CloudRide — đồ án Cloud Computing

Ứng dụng web đặt xe minh họa kiến trúc microservices. Người dùng nhập tên/địa chỉ để chọn điểm đón và điểm đến từ gợi ý hoặc chọn trên bản đồ, xem giá, đặt xe, xem vị trí tài xế và chọn thanh toán tiền mặt hoặc thanh toán trực tuyến **giả lập**. Không phát sinh giao dịch tiền thật.

## Kiến trúc

```mermaid
flowchart LR
  Browser --> Gateway
  Gateway --> User[User Service]
  Gateway --> Ride[Ride Service]
  Gateway --> Driver[Driver Service]
  Ride --> User
  Ride --> Driver
  Ride --> Payment[Payment Service]
  User --> UD[(User data)]
  Ride --> RD[(Ride data)]
  Driver --> DD[(Driver data)]
  Payment --> PD[(Payment data)]
```

Mỗi service là một tiến trình HTTP độc lập và có tệp dữ liệu riêng. Trong Docker Compose, các service chạy trong container riêng với volume riêng; gateway là cổng truy cập duy nhất. Ride Service gọi User, Driver và Payment qua HTTP. Đây là bản demo học tập, chưa có đăng nhập, bảo mật API, hàng đợi, phân tán giao dịch hay khả năng chịu lỗi cho môi trường sản xuất.

Tài xế là dữ liệu mẫu, vị trí tĩnh chứ không phải GPS thời gian thực. Giá = 12.000đ + 7.000đ/km, làm tròn lên 1.000đ; khoảng cách ước tính bằng 1,25 lần đường chim bay, tối thiểu 0,5 km, không phải chỉ đường thực tế. Dữ liệu thanh toán là giả lập; tiền mặt được đánh dấu trả sau.

## Chạy trên máy

Cài Node.js 18 trở lên, mở terminal trong thư mục này và chạy:

```bash
npm install
npm start
```

Truy cập http://localhost:3000. Cần kết nối Internet để tải thư viện bản đồ và bản đồ OpenStreetMap. Dừng bằng Ctrl+C. Dữ liệu lưu trong thư mục `data/`. Để chạy các kiểm tra: `npm test`.

## Chạy bằng Docker

Cài và khởi động Docker Desktop, sau đó chạy:

```bash
docker compose up --build
```

Truy cập http://localhost:3000. Dữ liệu được lưu trong Docker volumes. `docker compose down` dừng các container và giữ lại volumes.

## Chạy bằng Kubernetes (Docker Desktop)

Bật **Kubernetes** trong Docker Desktop, build image cục bộ và áp dụng các manifest trong thư mục `k8s/` (gồm `ConfigMap`, `Deployment`, `ClusterIP`, `NodePort`):

```powershell
docker build -t cloudride:local .
kubectl apply -f k8s/
kubectl get pods
```

Truy cập `http://localhost:30080`. Để thử cơ chế tự phục hồi (*self-healing*): `kubectl delete pod -l app=payment` rồi xem `kubectl get pods`. Dọn dẹp bằng `kubectl delete -f k8s/`.

## Triển khai 5 microservice lên Heroku + Neon PostgreSQL

Dự án hỗ trợ tách thành 5 app Heroku độc lập thông qua `Procfile` (`web: node boot.js`) và biến môi trường `SERVICE` (`user`, `driver`, `payment`, `ride`, `gateway`):

- Đặt `DATABASE_URL` cho từng service để tự động lưu dữ liệu vào **PostgreSQL** (ví dụ 4 database riêng trên Neon Free) thay cho tệp JSON trong `data/`.
- Đặt `INTERNAL_TOKEN` giống nhau trên cả 5 app (`gateway`, `user`, `driver`, `payment`, `ride`) để Gateway là cổng truy cập duy nhất và khóa mọi truy cập trực tiếp từ bên ngoài vào 4 microservice nội bộ (`403`).
- Đặt `USER_URL`, `DRIVER_URL`, `PAYMENT_URL`, `RIDE_URL` trỏ tới các app tương ứng (không có dấu `/` cuối).

Xem hướng dẫn lệnh chi tiết cho Docker Compose, Heroku, Neon và nội dung báo cáo tại [Hướng dẫn triển khai & báo cáo (Phần 3)](docs/deploy-report.md).

## Triển khai miễn phí trên Render

1. Tạo một repository GitHub **riêng cho thư mục đồ án này** và đẩy mã nguồn lên đó. Không đưa thư mục dữ liệu cá nhân hoặc `.env` lên GitHub.
2. Đăng nhập Render, chọn **New → Blueprint**, kết nối repository và chọn cấu hình `render.yaml` trong repository. Kiểm tra gói Free và chi phí hiển thị trước khi tạo.
3. Sau khi deploy xong, mở URL Render cung cấp. Với cấu hình này, bốn service và gateway chạy dưới dạng tiến trình riêng trong một web service; Docker Compose là cấu hình trình diễn các container riêng.

Gói Free của Render có thể ngủ sau khi không có truy cập và lần mở tiếp theo sẽ chậm. Hệ thống tệp của instance không bền vững: dữ liệu demo có thể bị mất khi khởi động lại, triển khai lại hoặc dừng/ngủ. Không lưu dữ liệu quan trọng. Xem [tài liệu Render](https://render.com/docs/free) để kiểm tra giới hạn hiện hành. Muốn dữ liệu bền vững và triển khai các container riêng trên cloud, dùng một máy ảo đủ điều kiện Always Free và Docker Compose, hoặc thêm cơ sở dữ liệu bên ngoài; việc đó cần tài khoản cloud và cấu hình tương ứng.

## API chính

| Phương thức | Đường dẫn qua gateway | Mục đích |
|---|---|---|
| GET | `/api/health` | Kiểm tra Gateway và trạng thái 4 service (`user`, `driver`, `payment`, `ride`) |
| POST | `/api/users` | Tạo người dùng demo, body `{ "name": "An" }` |
| GET | `/api/places?q=...&lat=...&lng=...` | Gợi ý tên/địa chỉ tại Việt Nam; tọa độ ưu tiên là tùy chọn |
| GET | `/api/places/reverse?lat=...&lng=...` | Tra địa chỉ gần ghim; giữ nguyên tọa độ đã chọn |
| GET | `/api/users/:id` | Xem thông tin người dùng |
| GET | `/api/drivers` | Danh sách tài xế mẫu |
| GET | `/api/drivers/:id` | Xem thông tin một tài xế |
| POST | `/api/quote` | Ước tính giá với `pickup`, `destination` là `{lat,lng}` |
| POST | `/api/rides` | Đặt xe với `userId`, `pickup`, `destination`, `method` (`cash` hoặc `demo`) |
| GET | `/api/rides` | Danh sách chuyến xe của một người dùng (bắt buộc `?userId=...`) |
| GET | `/api/rides/:id` | Xem chuyến xe và tài xế |

Gateway cung cấp `/health`, mỗi service cũng cung cấp `/health` trong mạng nội bộ. Không công khai trực tiếp Payment Service trong gateway.

## Tài liệu chi tiết cho báo cáo

- [Hướng dẫn sử dụng giao diện (Phần 1)](docs/frontend-guide.md)
- [Bảng API & sơ đồ trình tự đặt xe (Phần 2)](docs/backend-api.md)
- [Hướng dẫn triển khai Docker, Heroku + Neon & báo cáo (Phần 3)](docs/deploy-report.md)

## Tích hợp giao diện Khôi với main

Bản tích hợp dựa trên main `12a56a7`, giữ backend, lưu trữ JSON/PostgreSQL, health check, Docker, Kubernetes và cấu hình Cloud của bản chung. Gateway bổ sung hai API địa điểm bên cạnh các route hiện có; Dockerfile đóng gói cả `places.js`.

- Nhập từ 2 ký tự để xem gợi ý cho cả điểm đón và điểm đến. Hẹn giờ tìm là 1 ms, dùng lại gợi ý trong bộ nhớ và hủy truy vấn cũ; vẫn phải chọn một kết quả cụ thể trước khi đặt. Đây không phải cam kết nhận kết quả sau 1 ms.
- Tra cứu dùng Photon/OpenStreetMap miễn phí, không cần API key. Truy vấn mới phụ thuộc Internet và dữ liệu nguồn; máy chủ demo không bảo đảm tốc độ như Google. Gateway dùng bộ nhớ đệm 10 phút/100 truy vấn và một lượt gọi nguồn mỗi giây, dùng chung cho tìm tên và tra địa chỉ. Trình duyệt lưu gợi ý trong phiên tối đa 5 phút/50 truy vấn. Có thể cấu hình `GEOCODER_URL` ở Gateway để dùng máy chủ Photon tương thích khác.
- Địa chỉ tra từ tọa độ có thể là địa chỉ tham khảo/khu vực lân cận; app ghi chú và giữ nguyên ghim. Khi không tải được thư viện bản đồ, nhập và chọn hai địa điểm vẫn dùng được.
- Chỉ đặt sau khi báo giá thành công. Đổi điểm hủy báo giá cũ; lỗi tính giá có nút **Tính lại giá**. Form bị khóa khi đang gửi đặt xe, giữ đúng thông tin đã xác nhận và tránh bấm trùng sau thành công.
- Tính giá, đặt xe, khôi phục và kiểm tra trạng thái chờ tối đa 20 giây trên frontend, dài hơn `UPSTREAM_TIMEOUT_MS=15000` mặc định của Gateway. Nếu tăng timeout Gateway trên Cloud, cần điều chỉnh frontend tương ứng. Không tự gửi lại POST đặt xe khi mất phản hồi; gửi lại vẫn có thể tạo thêm chuyến vì backend chưa có idempotency.
- Thẻ kết quả có mã chuyến đầy đủ, giá thực tế, hành khách, địa chỉ và trạng thái thanh toán thật từ phản hồi. Có thể **Kiểm tra lại trạng thái** và **Đặt chuyến khác**. Tải lại trang khôi phục chuyến gần nhất từ máy chủ bằng ID lưu trong trình duyệt; tương thích cả ID do giao diện main cũ lưu. Tên và nhãn địa chỉ của bản mới được lưu cục bộ để khôi phục. Xóa điểm hoặc sửa hành trình bỏ thông tin khôi phục trên máy, không hủy/xóa chuyến trên backend.
- Health hiển thị trạng thái thực của 4 service khi tải trang. Bố cục một cột ở màn hình không quá 1050 px; gợi ý hỗ trợ phím mũi tên, Enter và Esc.

Chạy `npm ci` rồi `npm test` để kiểm tra cả backend, Gateway địa điểm và frontend. Kiểm thử địa điểm dùng dữ liệu mô phỏng, không phụ thuộc máy chủ Photon thật. Kiểm thử backend dùng các dải cổng riêng 3190–3234; không chạy hai bộ kiểm thử tích hợp đồng thời trên cùng máy. Docker Desktop cần có engine đang chạy trước khi build hoặc chạy Compose.

Gói bàn giao cũ dựa trên `1345a57` không áp dụng trực tiếp lên main mới. Khi bàn giao bản này, tạo bản vá từ main `12a56a7` hoặc commit các thay đổi trên nhánh tích hợp; không chép đè backend và cấu hình triển khai bằng snapshot cũ.
