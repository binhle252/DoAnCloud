 # Hướng dẫn sử dụng Giao diện đặt xe — CloudRide

Tài liệu phần giao diện người dùng (Phần 1) phục vụ báo cáo và demo đồ án CloudRide.

## 1. Quy trình đặt xe cho người dùng mới

1. **Mở ứng dụng trên trình duyệt:**
   - Truy cập `http://localhost:3000` (hoặc URL triển khai trên Cloud).
   - Quan sát góc trên bên phải: nhãn trạng thái hiển thị `● Hệ thống sẵn sàng (4/4 dịch vụ)` nghĩa là Gateway và cả 4 microservice đều đang hoạt động.
2. **Nhập tên người dùng:**
   - Điền họ tên vào ô **Tên của bạn** (tối đa 80 ký tự, không để trống).
3. **Chọn điểm đón và điểm đến trên bản đồ:**
   - Mặc định đang ở chế độ **Chọn điểm đón** (chấm xanh lá). Nhấn trực tiếp lên bản đồ hoặc nhấn **◎ Vị trí của tôi** để lấy tọa độ hiện tại.
   - Sau khi chọn điểm đón, hệ thống tự chuyển sang chế độ **Chọn điểm đến** (chấm cam). Nhấn điểm thứ hai trên bản đồ (hoặc dùng nút **Xóa điểm** nếu muốn chọn lại).
4. **Xem quãng đường ước tính và giá dự kiến:**
   - Khi đủ hai điểm khác nhau, giao diện gọi `POST /api/quote` và hiển thị **Quãng đường ước tính (km)** cùng **Giá chuyến đi (₫)**.
5. **Chọn phương thức thanh toán và đặt xe:**
   - Chọn **Tiền mặt khi hoàn thành** (`cash`) hoặc **Thanh toán trực tuyến giả lập** (`demo`).
   - Nhấn **Xác nhận đặt xe**. Hệ thống tạo người dùng (`POST /api/users`) và đặt chuyến (`POST /api/rides`).
6. **Theo dõi tài xế và trạng thái chuyến:**
   - Khung kết quả bên dưới bản đồ hiển thị trạng thái **Đã gán tài xế**, tên tài xế, loại xe, biển số, mã chuyến, quãng đường, giá tiền và trạng thái thanh toán (`Trả tiền mặt khi hoàn thành` hoặc `Đã thanh toán giả lập`).
   - Bản đồ tự căn khung nhìn thấy điểm đón, điểm đến và vị trí tài xế mô phỏng (chấm xanh dương).
   - Có thể nhấn **Kiểm tra lại trạng thái** (gọi `GET /api/rides/:id`) hoặc **Đặt chuyến mới** để demo tiếp ca khác.

## 2. Xử lý thông báo lỗi khi thiếu dữ liệu hoặc API lỗi

| Tình huống | Phản hồi trên giao diện |
|---|---|
| Bỏ trống tên (hoặc chỉ nhập dấu cách) | Hiện thông báo `Vui lòng nhập tên của bạn.` và đưa con trỏ về ô nhập tên |
| Chưa chọn điểm đón | Hiện thông báo `Vui lòng chọn điểm đón trên bản đồ.` |
| Chưa chọn điểm đến | Hiện thông báo `Vui lòng chọn điểm đến trên bản đồ.` |
| Chọn trùng một điểm cho đón và đến | Hiện thông báo `Điểm đón và điểm đến không được trùng nhau.` |
| Từ chối quyền định vị hoặc trình duyệt không hỗ trợ | Hiện thông báo hướng dẫn chọn trực tiếp trên bản đồ |
| Mất kết nối máy chủ hoặc có microservice dừng | Nhãn tiêu đề chuyển cảnh báo đỏ; form đặt xe hiện lỗi tiếng Việt từ API |

## 3. Bảng kiểm giao diện trên máy tính & điện thoại

- **Máy tính (Desktop >= 800px):** Bố cục 2 cột (form đặt xe 410px bên trái, bản đồ 510px bên phải), đầy đủ legend và kết quả chuyến.
- **Điện thoại (Mobile <= 800px):** Bố cục xếp 1 cột, bản đồ hiển thị trước (cao 320px), nút thao tác tự xuống hàng gọn gàng, ô nhập liệu cỡ chữ 16px tránh tự zoom trên trình duyệt di động.
 