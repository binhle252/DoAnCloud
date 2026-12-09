# Hướng dẫn sử dụng Giao diện đặt xe — CloudRide

Tài liệu phần giao diện người dùng (Phần 1) mô tả chính xác các màn hình và hành vi đang chạy thực tế trong bản CloudRide hiện tại.

## 1. Quy trình đặt xe cơ bản (Tab Đặt xe)

1. **Mở ứng dụng trên trình duyệt:**
   - Truy cập `http://localhost:3000` (hoặc URL triển khai trên Cloud).
   - Nhãn trạng thái ở góc trên bên phải hiển thị `● Hệ thống sẵn sàng (4/4 dịch vụ)` khi API Gateway và cả 4 microservice đều hoạt động bình thường.
2. **Nhập tên người dùng (hoặc đăng nhập tài khoản):**
   - Nếu chưa đăng nhập, điền họ tên vào ô **Tên của bạn** (tối đa 80 ký tự, không để trống).
   - Nếu đã đăng nhập, ô tên tự động đồng bộ theo tài khoản đang sử dụng; khi đăng xuất hoặc đổi tài khoản sẽ tự cập nhật lại.
3. **Chọn điểm đón và điểm đến:**
   - Nhập từ 2 ký tự vào ô tìm kiếm điểm đón/điểm đến để xem gợi ý từ dịch vụ Photon/OpenStreetMap, chọn bằng chuột hoặc phím mũi tên + Enter (`Esc` đóng gợi ý, nút `×` xóa ô).
   - Có thể nhấn trực tiếp trên bản đồ Leaflet hoặc bấm **◎ Vị trí của tôi** để chọn điểm đón theo vị trí trình duyệt. Sau khi có điểm đón, bản đồ tự chuyển sang chế độ chọn điểm đến. Bấm **Xóa điểm đã chọn** để chọn lại từ đầu.
4. **Xem quãng đường ước tính và giá dự kiến:**
   - Khi đủ hai điểm khác nhau, giao diện gọi `POST /api/quote` và hiển thị **Quãng đường ước tính (km)** cùng **Giá chuyến đi (₫)** do máy chủ tính. Thay đổi điểm đón/đến sẽ hủy báo giá cũ; khi lỗi có thể bấm **Tính lại giá**.
5. **Chọn phương thức thanh toán và đặt xe:**
   - Chọn **Tiền mặt khi hoàn thành** (`cash`) hoặc **Thanh toán trực tuyến giả lập** (`demo`).
   - Nhấn **Xác nhận đặt xe**. Nếu đã đăng nhập, hệ thống dùng `userId` của tài khoản đang đăng nhập; nếu chưa đăng nhập, giao diện gọi `POST /api/users` trước rồi gọi `POST /api/rides`.
6. **Theo dõi tài xế và trạng thái chuyến:**
   - Thẻ kết quả bên dưới bản đồ hiển thị trạng thái **Đã phân công tài xế**, tên tài xế, loại xe, biển số, mã chuyến đầy đủ, hành khách, hai địa chỉ, quãng đường, giá tiền và trạng thái thanh toán (`Chưa thanh toán` với `cash`, hoặc `Đã thanh toán giả lập` khi `demo` trả `paid`).
   - Có thể nhấn **Kiểm tra lại trạng thái** hoặc **Đặt chuyến khác**. Mã chuyến gần nhất được lưu tạm trong `localStorage` để khôi phục khi tải lại trang.

## 2. Xử lý thông báo lỗi khi thiếu dữ liệu hoặc API lỗi

| Tình huống | Phản hồi trên giao diện |
|---|---|
| Bỏ trống tên (hoặc chỉ nhập dấu cách) | Hiện thông báo `Vui lòng nhập tên của bạn.` và đưa con trỏ về ô nhập tên |
| Chưa chọn điểm đón / điểm đến | Hiện thông báo `Vui lòng chọn điểm đón trên bản đồ.` / `Vui lòng chọn điểm đến trên bản đồ.` |
| Chọn trùng một điểm cho đón và đến | Hiện thông báo `Điểm đón và điểm đến không được trùng nhau.` |
| Từ chối quyền định vị hoặc trình duyệt không hỗ trợ | Hiện thông báo hướng dẫn chọn trực tiếp trên bản đồ |
| Mất kết nối máy chủ hoặc có microservice dừng | Nhãn trạng thái đầu trang chuyển cảnh báo đỏ; biểu mẫu hiện thông báo lỗi tiếng Việt từ API |
| Phiên đăng nhập hết hạn hoặc không hợp lệ (`401`) | Tự động đăng xuất phiên cũ và mở hộp thoại đăng nhập |
| Không tải được Leaflet/bản đồ | Hiện hướng dẫn; vẫn có thể nhập và chọn hai địa điểm từ gợi ý |
| Mất phản hồi sau khi gửi đặt xe | Giữ nguyên thông tin và không tự gửi lại `POST` để tránh tạo trùng chuyến |

## 3. Đáp ứng đa thiết bị (Desktop và Mobile)

- **Máy tính (`> 1050px`):** Bố cục 2 cột, biểu mẫu bên trái, bản đồ và kết quả bên phải; tiêu đề có khoảng cách thoáng (`gap: 16px`) giữa thanh điều hướng và khối trạng thái.
- **Màn hình nhỏ (`<= 1050px` và Mobile `390px`):** Tự động chuyển bố cục 1 cột không tràn ngang, ô nhập hỗ trợ cỡ chữ phù hợp trên di động; mỗi khi chuyển tab, bản đồ Leaflet tự gọi `map.invalidateSize()` qua sự kiện `cloudride:tab-shown` để hiển thị đầy đủ kích thước.

## 4. Kiểm thử tự động và kiểm chứng trình duyệt

- **Bộ kiểm thử tự động (`npm test`):** Đạt **121 / 121 ca** (`0` thất bại, `5` suites thuộc `6` tệp), bao gồm 82 ca frontend (`test/frontend-quote.test.js`), 19 ca tìm kiếm địa điểm (`test/places.test.js`), 11 ca tích hợp (`test/integration.test.js`), 5 ca bảo mật và phân quyền (`test/hardening.test.js`), 3 ca vòng đời/RBAC (`test/lifecycle-auth.test.js`) và 1 ca Gateway địa điểm (`test/gateway-places.test.js`).
- **Kiểm tra thực tế trên Chrome (Desktop `1280×800` và Mobile `390×844`):** Đạt **0 Console errors / 0 Page Errors**, xác nhận tab **Quản trị** ẩn khi chưa đăng nhập Admin, luồng đăng nhập/đăng xuất `admin`/`admin`, luồng khách hàng đặt xe (`4,19 km` / `42.000 ₫`) hiển thị đúng giờ Việt Nam và giao diện Mobile không vỡ bố cục.
- **Giới hạn mô phỏng:** Vị trí tài xế là tọa độ mô phỏng, quãng đường là ước tính hình học và thanh toán trực tuyến/hoàn tiền là giả lập, không có giao dịch tiền thật.

## 5. Tài khoản phân quyền và 4 Tab nghiệp vụ

Giao diện thanh điều hướng dùng tiếng Việt thống nhất (không dùng ký hiệu `&`), đăng nhập trực tiếp qua biểu mẫu **Đăng nhập / Đăng ký**:

- **Đăng nhập / Đăng ký (`#authTrigger`):**
  - Cho phép đăng ký vai trò **Khách hàng** (`customer`) hoặc **Tài xế** (`driver`, mặc định trạng thái `pending` chờ Admin duyệt).
  - Hỗ trợ đăng nhập bằng số điện thoại (khách/tài xế/admin mẫu) hoặc tên tài khoản (`admin` / `admin` cấu hình qua biến môi trường).
- **Tab Đặt xe:** Tìm địa điểm, xem báo giá máy chủ, đặt xe và theo dõi kết quả.
- **Tab Lịch sử và Giao dịch:** Hiển thị tổng số chuyến, chuyến hoàn thành, tổng tiền thanh toán, tự động đồng bộ mỗi **5 giây** khi đang mở tab và định dạng thời gian theo giờ Việt Nam (`Asia/Ho_Chi_Minh`). Cho phép hủy chuyến khi chưa chạy (`driver_assigned`); nếu chuyến thanh toán giả lập `demo` bị hủy sẽ chuyển trạng thái thanh toán thành **Đã hoàn tiền giả lập** (`refunded`).
- **Tab Tài xế (Nhận chuyến và Định vị):** Hiển thị danh sách chuyến được gán; nếu hồ sơ đang `pending` sẽ hiện rõ thông báo chờ duyệt; nếu bị từ chối (`rejected`) sẽ hiện lý do và biểu mẫu **Cập nhật và Nộp lại hồ sơ**; khi tài xế đã `approved` có thể cập nhật tọa độ mô phỏng và chuyển trạng thái chuyến (`Bắt đầu chạy` → `Hoàn thành và Thu tiền`, tự động chốt chuyến tiền mặt thành `paid`).
- **Tab Quản trị (Duyệt và Khóa tài xế):** Được **ẩn hoàn toàn** với khách hoặc tài xế (chỉ xuất hiện khi đăng nhập tài khoản `role === 'admin'`, và tự ẩn + quay về tab `Đặt xe` khi đăng xuất). Admin có thể duyệt (`approved`), từ chối (`rejected` kèm ghi chú), mở khóa hoặc khóa (`locked`) tài xế (hệ thống chặn khóa nếu tài xế đang chạy chuyến `in_progress`).
