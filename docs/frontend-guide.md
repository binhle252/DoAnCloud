# Hướng dẫn sử dụng Giao diện đặt xe — CloudRide

Tài liệu phần giao diện người dùng (Phần 1) phục vụ báo cáo và demo đồ án CloudRide.

## 1. Quy trình đặt xe cho người dùng mới

1. **Mở ứng dụng trên trình duyệt:**
   - Truy cập `http://localhost:3000` (hoặc URL triển khai trên Cloud).
   - Quan sát góc trên bên phải: nhãn trạng thái hiển thị `● Hệ thống sẵn sàng (4/4 dịch vụ)` nghĩa là Gateway và cả 4 microservice đều đang hoạt động.
2. **Nhập tên người dùng:**
   - Điền họ tên vào ô **Tên của bạn** (tối đa 80 ký tự, không để trống).
3. **Nhập hoặc chọn điểm đón và điểm đến:**
   - Nhập từ 2 ký tự trong ô điểm đón/điểm đến để xem gợi ý, kể cả khi đang gõ dở. Thêm quận/thành phố khi có nhiều nơi trùng tên, rồi chọn đúng kết quả bằng chuột hoặc mũi tên và Enter. Esc đóng gợi ý; nút × xóa từng ô.
   - Có thể nhấn trực tiếp trên bản đồ hoặc **◎ Vị trí của tôi** để chọn điểm đón. Sau khi chọn điểm đón trên bản đồ, app chuyển sang chọn điểm đến. **Xóa điểm đã chọn** bắt đầu lại hành trình.
   - Nhãn địa chỉ tham khảo/khu vực lân cận không thay đổi tọa độ ghim. Nếu không có dữ liệu địa chỉ, app giữ vị trí và thông báo rõ.
4. **Xem quãng đường ước tính và giá dự kiến:**
   - Khi đủ hai điểm khác nhau, giao diện gọi `POST /api/quote` và hiển thị **Quãng đường ước tính (km)** cùng **Giá chuyến đi (₫)**. Chỉ cho đặt khi báo giá mới thành công; đổi điểm bỏ báo giá cũ. Khi lỗi, dùng **Tính lại giá** mà không phải chọn lại hai điểm.
5. **Chọn phương thức thanh toán và đặt xe:**
   - Chọn **Tiền mặt khi hoàn thành** (`cash`) hoặc **Thanh toán trực tuyến giả lập** (`demo`).
   - Nhấn **Xác nhận đặt xe**. Hệ thống tạo người dùng (`POST /api/users`) và đặt chuyến (`POST /api/rides`).
6. **Theo dõi tài xế và trạng thái chuyến:**
   - Khung kết quả bên dưới bản đồ hiển thị trạng thái **Đã phân công tài xế**, tên tài xế, loại xe, biển số, mã chuyến đầy đủ, hành khách, hai địa chỉ, quãng đường, giá tiền và trạng thái thanh toán. Tiền mặt hiển thị **Chưa thanh toán**; trực tuyến chỉ hiển thị **Đã thanh toán giả lập** khi máy chủ trả `paid`. Trạng thái chưa rõ không được coi là đã thanh toán.
   - Bản đồ tự căn khung nhìn thấy điểm đón, điểm đến và vị trí tài xế mô phỏng (chấm xanh dương).
   - Có thể nhấn **Kiểm tra lại trạng thái** (gọi `GET /api/rides/:id`) hoặc **Đặt chuyến khác** để demo ca tiếp. Nút xác nhận bị khóa sau thành công để tránh bấm lặp.
   - Tải lại trang khôi phục chuyến gần nhất từ máy chủ bằng ID lưu trên trình duyệt. ID của giao diện main cũ vẫn dùng được; tên và địa chỉ đã lưu bởi bản mới được khôi phục nếu khớp chuyến. Sửa hành trình hoặc xóa điểm bỏ thông tin khôi phục cục bộ, không hủy chuyến trên máy chủ.

## 2. Xử lý thông báo lỗi khi thiếu dữ liệu hoặc API lỗi

| Tình huống | Phản hồi trên giao diện |
|---|---|
| Bỏ trống tên (hoặc chỉ nhập dấu cách) | Hiện thông báo `Vui lòng nhập tên của bạn.` và đưa con trỏ về ô nhập tên |
| Chưa chọn điểm đón | Hiện thông báo `Vui lòng chọn điểm đón trên bản đồ.` |
| Chưa chọn điểm đến | Hiện thông báo `Vui lòng chọn điểm đến trên bản đồ.` |
| Chọn trùng một điểm cho đón và đến | Hiện thông báo `Điểm đón và điểm đến không được trùng nhau.` |
| Từ chối quyền định vị hoặc trình duyệt không hỗ trợ | Hiện thông báo hướng dẫn chọn trực tiếp trên bản đồ |
| Mất kết nối máy chủ hoặc có microservice dừng | Nhãn tiêu đề chuyển cảnh báo đỏ; form đặt xe hiện lỗi tiếng Việt từ API |
| Không tải được Leaflet/bản đồ | Hiện hướng dẫn; vẫn có thể nhập và chọn hai địa điểm từ gợi ý |
| Mất phản hồi sau khi gửi đặt xe | Giữ thông tin và cảnh báo thử lại có thể tạo thêm chuyến; không tự gửi lại POST |
| Tìm kiếm địa điểm chậm hoặc thiếu kết quả | Thêm quận/thành phố hoặc dùng bản đồ; nguồn Photon miễn phí phụ thuộc Internet và dữ liệu OpenStreetMap |

## 3. Bảng kiểm giao diện trên máy tính & điện thoại

- **Máy tính (> 1050px):** Bố cục 2 cột, form bên trái, bản đồ và kết quả bên phải.
- **Màn hình <= 1050px:** Một cột, bản đồ hiển thị trước. Màn hình <= 480px có bản đồ cao 300px, nút định vị đủ chiều rộng, ô tìm địa điểm cỡ chữ 16px. Các ô số liệu xếp lại khi thiếu chỗ, không tách số và đơn vị.
- **Bàn phím:** Tab chuyển ô/nút; mũi tên, Enter và Esc thao tác gợi ý; focus rõ ràng. **Đặt chuyến khác** đưa focus về ô điểm đón.

## 4. Giới hạn và kiểm thử bản tích hợp

Tài xế, thanh toán và khoảng cách đều là mô phỏng như tài liệu backend. Tra địa điểm không cần API key; mức hẹn giờ 1 ms chỉ là thời gian trước khi tìm, không bảo đảm tốc độ Google. Tính giá, đặt xe, khôi phục và kiểm tra trạng thái có timeout frontend 20 giây; GPS 10 giây. Nhãn health phản ánh lần kiểm tra khi tải trang, không phải giám sát liên tục.

`npm test` chạy kiểm thử backend cùng kiểm thử quản lý báo giá, gợi ý, thanh toán, khôi phục, phản hồi muộn, thao tác khi thiếu thư viện bản đồ và Gateway tra địa điểm. Các bài tra địa điểm dùng nguồn mô phỏng; cần demo thêm với Photon thật và trình duyệt trước khi bàn giao. Chưa thể suy ra khả năng chạy PostgreSQL/Cloud thật chỉ từ kiểm thử lưu trữ JSON cục bộ.
