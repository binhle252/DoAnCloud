# Hướng dẫn sử dụng Giao diện đặt xe — CloudRide

Tài liệu phần giao diện người dùng (Phần 1) mô tả chính xác các màn hình và hành vi đang chạy thực tế trong bản CloudRide hiện tại.

## 1. Quy trình đặt xe cơ bản (Tab Đặt xe)

1. **Mở ứng dụng và Đăng nhập bắt buộc (Login Gate):**
   - Truy cập `http://localhost:3000` (hoặc URL triển khai trên Cloud).
   - Ở trạng thái chưa đăng nhập, hệ thống **chỉ hiển thị màn hình Đăng nhập / Đăng ký** (ẩn toàn bộ tab và bản đồ phía sau). Đăng nhập tài khoản **Khách hàng** (`0398476100` / `123456` hoặc tự đăng ký mới) để vào giao diện đặt xe (không còn ô nhập tên `#name` trên form).
2. **Chọn điểm đón và điểm đến:**
   - Khi tải trang (nếu cho phép quyền vị trí), giao diện tự động thử lấy **Vị trí của tôi** làm điểm đón mặc định; hoặc người dùng nhấn nút **◎ Vị trí của tôi**.
   - Nhập từ 2 ký tự vào ô tìm kiếm điểm đón/điểm đến để xem gợi ý địa điểm cụ thể từ dịch vụ Photon/OpenStreetMap (đã lọc bỏ kết quả chung chung như tên thành phố/quận/phường), chọn bằng chuột hoặc phím mũi tên + Enter (`Esc` đóng gợi ý, nút `×` xóa ô).
   - Có thể nhấn trực tiếp hoặc kéo ghim xanh/cam trên bản đồ Leaflet để tinh chỉnh vị trí. Bấm **Xóa điểm đã chọn** để đặt lại từ đầu.
3. **Xem tuyến đường thực tế OSRM và giá dự kiến:**
   - Khi khách đã chọn hai điểm khác nhau, giao diện gọi `POST /api/quote` để hiển thị tuyến đường, quãng đường, thời gian, giá và số tài xế rảnh trong bán kính 5 km quanh điểm đón. Chuyến dài hơn 50 km hoặc không có xe thì nút đặt bị khóa. Nếu tài xế cuối cùng rời trang trước lúc khách xác nhận, hệ thống báo hết xe và cho **Tìm lại tài xế**. Khi giá thay đổi hoặc dịch vụ báo giá gặp lỗi, khách có thể bấm **Tính lại giá**.
4. **Chọn phương thức thanh toán và xác nhận đặt xe:**
   - Chọn **Tiền mặt khi hoàn thành** (`cash`) hoặc **Ví trực tuyến giả lập (giữ tiền tạm)** (`demo`).
   - Nhấn **Xác nhận đặt xe**: trình duyệt gửi `POST /api/rides` kèm Bearer Token Khách hàng và tự động gắn tên hành khách theo tài khoản (nếu phiên đăng nhập vừa hết hạn `401`, hệ thống đẩy về màn hình đăng nhập lại).
5. **Màn hình Theo dõi chuyến đi theo thời gian thực:**
   - Ngay khi đặt thành công, cột trái thay thế hoàn toàn form đặt cũ bằng **Màn hình theo dõi chuyến** có thanh tiến trình 5 bước (`Tìm xe → Nhận chuyến → Đã đến → Đang đi → Hoàn thành`), đồng bộ tự động mỗi **3 giây** (không cần bấm nút kiểm tra thủ công) và tự ngừng khi chuyến kết thúc hoặc tab trình duyệt bị ẩn.
   - Khi có tài xế nhận chuyến (`ASSIGNED`), bản đồ hiển thị xe tài xế di chuyển dần tới điểm đón theo vị trí nội suy từ máy chủ cùng **ETA** (`Tài xế cách bạn X km, khoảng Y phút`), tiếp tục chuyển qua **Đã đến điểm đón** (`ARRIVED`), **Đang trong chuyến đi** (`IN_PROGRESS`) và **Hoàn thành** (`COMPLETED`).
   - Có thể bấm **Hủy chuyến** ở các bước `SEARCHING`, `ASSIGNED`, `ARRIVED`; ở bước `IN_PROGRESS` nút hủy của khách sẽ ẩn.

## 2. Xử lý thông báo lỗi khi thiếu dữ liệu hoặc API lỗi

| Tình huống | Phản hồi trên giao diện |
|---|---|
| Chưa đăng nhập | Chỉ hiển thị màn hình Đăng nhập / Đăng ký; ẩn toàn bộ tab và bản đồ phía sau |
| Đang đăng nhập vai trò Tài xế hoặc Admin mà gọi đặt xe | Hiện thông báo `Chỉ tài khoản khách hàng mới được đặt chuyến.` |
| Chưa chọn điểm đón / điểm đến | Hiện hướng dẫn chọn điểm trên bản đồ hoặc từ gợi ý |
| Chọn trùng một điểm cho đón và đến | Hiện thông báo `Điểm đón và điểm đến không được trùng nhau.` |
| Từ chối quyền định vị hoặc trình duyệt không hỗ trợ | Hiện thông báo hướng dẫn chọn trực tiếp trên bản đồ hoặc nhập địa điểm |
| Phiên đăng nhập hết hạn hoặc không hợp lệ (`401`) | Tự động đăng xuất phiên cũ và mở hộp thoại đăng nhập |
| Không tải được Leaflet/bản đồ | Hiện hướng dẫn; vẫn có thể nhập và chọn hai địa điểm từ gợi ý |
| Mất phản hồi sau khi gửi đặt xe | Giữ nguyên thông tin và không tự gửi lại `POST` để tránh tạo trùng chuyến |

## 3. Đáp ứng đa thiết bị (Desktop và Mobile)

- **Máy tính (`> 1050px`):** Bố cục 2 cột, biểu mẫu/màn hình theo dõi bên trái, bản đồ bên phải; thẻ giá 3 cột gọn không chồng chữ.
- **Màn hình nhỏ (`<= 1050px` và Mobile `390px`):** Tự động chuyển bố cục 1 cột không tràn ngang; mỗi khi chuyển tab, bản đồ Leaflet tự gọi `map.invalidateSize()` qua sự kiện `cloudride:tab-shown` để hiển thị đầy đủ kích thước.

## 4. Kiểm thử tự động và kiểm chứng trình duyệt

- **Bộ kiểm thử tự động (`npm test`):** Đạt **133 / 133 ca** (`0` thất bại, `6` suites trên `7` tệp), trong đó [frontend-quote.test.js](../test/frontend-quote.test.js) gồm **85 ca** bao phủ tìm kiếm địa điểm, báo giá OSRM, mở đăng nhập giữ nguyên điểm/giá, chặn vai trò không phải khách, khôi phục chuyến có Bearer Token và đăng xuất tự xóa tracker cũ.
- **Kiểm tra trên Chrome** bằng hai tab. Đăng nhập tài xế `0398476103` trước, sau đó đăng nhập khách `0398476100` ở tab còn lại. Cả hai dùng mật khẩu mẫu `123456`. Chọn điểm đón ở 97 Man Thiện và quan sát số xe. Đóng tab tài xế rồi bấm đặt xe để kiểm tra thông báo hết xe nếu đây là tài xế cuối cùng.
- **Giới hạn mô phỏng:** Vị trí tài xế và chuyển động xe là mô phỏng trên máy chủ, thanh toán trực tuyến (`demo`) và hoàn tiền (`REFUNDED`) là giả lập, không có giao dịch tiền thật.

## 5. Tài khoản phân quyền và 4 Tab nghiệp vụ

Giao diện thanh điều hướng dùng tiếng Việt thống nhất (không dùng ký hiệu `&`), phân quyền rõ từng tab theo đúng vai trò đang đăng nhập:

- **Đăng nhập / Đăng ký (`#authTrigger`):**
  - Hỗ trợ đăng ký vai trò **Khách hàng** (`customer`) hoặc **Tài xế** (`driver`, mặc định trạng thái `pending` chờ Admin duyệt) với số điện thoại **10 chữ số chuẩn Việt Nam** (đầu `03/05/07/08/09`, hỗ trợ `+84`).
  - Khách mẫu dùng `0398476100` đến `0398476102`. Tài xế dùng `0398476103` đến `0398476112`. Mật khẩu mẫu là `123456`. Tài khoản quản trị mặc định dùng `admin` / `admin`.
- **Tab Đặt xe (chỉ hiện sau khi đăng nhập Khách hàng):** Tìm địa điểm, xem tuyến OSRM và báo giá, xác nhận đặt xe và theo dõi chuyến đi trực tiếp.
- **Tab Lịch sử và Giao dịch (Khách hàng và Tài xế):** Hiển thị tổng số chuyến, chuyến hoàn thành, tổng tiền thanh toán (`CAPTURED`), tự động đồng bộ mỗi **3 giây** theo giờ Việt Nam (`Asia/Ho_Chi_Minh`). Khi khách hủy chuyến `demo` đang giữ tiền (`AUTHORIZED`), trạng thái thanh toán chuyển thành **Đã hoàn / hủy giữ tiền** (`REFUNDED`).
- **Tab Tài xế (chỉ vai trò Tài xế):** Có nút bật/tắt **Đang trực tuyến (Online) / Ngoại tuyến (Offline)**, bản đồ tương tác chọn/kéo ghim vị trí tài xế (kèm nút **Vị trí của tôi** và 4 nút khu vực nhanh, có delay đồng bộ `5 giây` sau mỗi lần đổi tọa độ). Nhận/từ chối các chuyến `SEARCHING` trong bán kính `5 km` theo mô hình ai nhận trước được trước, và cập nhật đầy đủ các bước: **Đã đến điểm đón** (`ARRIVED`) → **Đã đón khách — Bắt đầu chạy** (`IN_PROGRESS`) → **Hoàn thành và Thu tiền** (`COMPLETED` chốt `CAPTURED`). Nếu hồ sơ đang `pending` hoặc bị từ chối (`rejected`), giao diện hiển thị rõ thông báo và biểu mẫu **Nộp lại hồ sơ**.
  - Tài xế xem địa chỉ điểm đón và điểm đến trên thẻ chuyến. Nếu chưa có tên địa chỉ, giao diện tra cứu theo tọa độ. Mở nhiều tab cùng tài khoản chỉ tính một xe. Đóng tab cuối sẽ báo offline. Nếu trình duyệt ngắt đột ngột, máy chủ chờ tối đa 75 giây từ lần liên lạc cuối cùng.
- **Tab Quản trị và Hệ thống (chỉ hiện với vai trò Admin):** Ẩn hoàn toàn với khách và tài xế. Hiển thị:
  1. **Giám sát Microservices (System Health):** Trạng thái `Sẵn sàng`, chế độ lưu trữ (`JSON`/`POSTGRES`) và độ trễ `ms` của 4 microservice (`User`, `Driver`, `Payment (ẩn)`, `Ride`), cập nhật mỗi **10 giây**.
  2. **Nhật ký luồng sự kiện chuyến đi (Event Log phân tán):** Theo dõi từng bước gọi thật giữa Gateway → Ride → User / Driver / Payment / OSRM kèm `x-request-id` và độ trễ `ms`, có nút **Đồng bộ thanh toán treo** khi xảy ra `paymentSyncPending`.
  3. **Duyệt và Khóa tài xế:** Duyệt (`approved`), từ chối (`rejected` kèm ghi chú), mở khóa hoặc khóa (`locked`, chặn `409` nếu tài xế đang chạy chuyến `IN_PROGRESS`).
  4. Thẻ tài xế hiển thị một dòng địa chỉ. Khi đang chạy chuyến, quản trị viên thấy vị trí mô phỏng trên tuyến. Khi tài xế ngoại tuyến, thẻ ghi rõ vị trí đã lưu. Nếu chưa có ghim do tài xế cung cấp, hồ sơ mới hiển thị **Chưa có vị trí**. Nếu dịch vụ tra địa chỉ bị gián đoạn, thẻ hiển thị tọa độ.
