# Bàn giao tiến độ & Hướng dẫn kiểm tra nhanh — Nhóm 8 (CloudRide)

Tài liệu tóm tắt toàn bộ phần đã hoàn thiện (Phần 1, Phần 2, Phần 3 + Docker + Kubernetes + Heroku + Neon + CI/CD) gửi **Bình** và **Khôi** kiểm tra, ghép báo cáo Word/Slide và chuẩn bị bảo vệ ngày **14/12**.

- **Nhóm 8:** Đặng Ngọc Sơn · Lê Thanh Bình · Đinh Hoàng Trọng Khôi
- **Repository:** `https://github.com/binhle252/DoAnCloud`
- **Nhánh đã hoàn thiện:** `son-docker-cloud` (đã mở **Pull Request #1** vào `main`, GitHub Actions CI xanh 2/2 check)

---

## 1. Tổng hợp những gì đã hoàn thiện

| Phần | Nội dung đã hoàn thành | Tài liệu ghép vào Word |
|---|---|---|
| **Phần 1 — Giao diện & UX** | Hoàn thiện luồng nhập tên → chọn điểm đón/đến → tính giá → thanh toán `cash` / `demo` → xem tài xế & trạng thái chuyến; thêm nút **Xóa điểm**, **Kiểm tra lại trạng thái**, **Đặt chuyến mới**; bắt lỗi thiếu dữ liệu từng bước, lỗi trùng điểm, lỗi kết nối API; thanh tiêu đề tự kiểm tra `4/4 dịch vụ`; đã test cả Desktop (`1280×800`) và Mobile (`390×844`) | [docs/frontend-guide.md](./frontend-guide.md) |
| **Phần 2 — Backend & Kiểm thử** | Hoàn thiện Gateway + 4 microservice (`user`, `driver`, `payment`, `ride`), hỗ trợ song song lưu tệp JSON (local/Docker) và PostgreSQL (Neon trên Cloud, bật xác minh SSL mặc định); chuẩn hóa mã lỗi `400` / `403` / `404` / `413` / `502` / `503`; log request từng service; khóa **cả 4 service nội bộ** bằng `INTERNAL_TOKEN` và bắt buộc `userId` khi gọi `GET /api/rides`; **11/11 test (`npm test`) chạy qua 100%** | [docs/backend-api.md](./backend-api.md) |
| **Phần 3 — Docker, Cloud, K8s & CI/CD** | - **Docker Compose:** `USER node` không đặc quyền, 5 container `(healthy)`, 4 volume riêng, chỉ Gateway mở `:3000`, đã test chặn `/api/payments` (`404`), dừng `payment` (`503` / badge `3/4`), `down`/`up` giữ dữ liệu.<br>- **Heroku (5 app) + Neon (4 DB Postgres):** Deploy 5 app tách biệt + 4 database `user_db`, `driver_db`, `payment_db`, `ride_db`; `/api/health` trả `4/4 ok` (`storage: "postgres"`), gọi thẳng service nội bộ thiếu `INTERNAL_TOKEN` bị chặn `403`.<br>- **Kubernetes (`k8s/`):** `ConfigMap`, 4 `PersistentVolumeClaim` (`user-pvc`, `driver-pvc`, `payment-pvc`, `ride-pvc`), 5 `Deployment` non-root, 4 `ClusterIP`, 1 `NodePort :30080`; test self-healing giữ nguyên dữ liệu nhờ PVC.<br>- **CI/CD:** `.github/workflows/ci.yml` chạy `npm test` + `docker build` trên PR và tự đẩy image lên `ghcr.io` khi merge vào `main` | [docs/deploy-report.md](./deploy-report.md) |

---

## 2. Danh sách 5 app đã triển khai trên Heroku

- **Web demo (Gateway):** `https://n22dccn070-cloudride-gateway-e42cc1a0181a.herokuapp.com`
- **User Service:** `https://n22dccn070-cloudride-user-061470b70e33.herokuapp.com`
- **Driver Service:** `https://n22dccn070-cloudride-driver-849efd94f8ce.herokuapp.com`
- **Payment Service:** `https://n22dccn070-cloudride-payment-051eee373fed.herokuapp.com` *(cả 4 service nội bộ đều chặn gọi trực tiếp thiếu `INTERNAL_TOKEN` → `403`)*
- **Ride Service:** `https://n22dccn070-cloudride-ride-1b1aea4d76a5.herokuapp.com`

> **Lưu ý:** Cả 5 app Heroku đang được scale về `web=0` để tránh phát sinh chi phí thẻ trước ngày thi. Dữ liệu vẫn được giữ nguyên trong 4 database PostgreSQL trên Neon. Sáng ngày báo cáo **14/12** (trước giờ thi ~15 phút), Sơn sẽ chạy lệnh bật lại `web=1` cho cả 5 app.

---

## 3. Hướng dẫn Bình & Khôi kéo code về kiểm tra (chỉ ~3 phút)

### Cách 1: Chạy bằng Node.js
```powershell
git clone -b son-docker-cloud https://github.com/binhle252/DoAnCloud.git
cd DoAnCloud
npm install
npm test
npm start
```
Mở trình duyệt vào `http://localhost:3000`.

### Cách 2: Chạy bằng Docker Compose (khuyên dùng)
```powershell
git clone -b son-docker-cloud https://github.com/binhle252/DoAnCloud.git
cd DoAnCloud
docker compose up --build -d
docker compose ps
```
Mở `http://localhost:3000` (hoặc gọi `curl.exe http://localhost:3000/api/health`). Dừng bằng `docker compose down`.

---

## 4. Việc nhóm còn lại trước ngày báo cáo (14/12)

1. **Review & Merge PR #1:** Bình kiểm tra nhánh `son-docker-cloud` trên GitHub và bấm **Merge pull request** gộp vào `main`.
2. **Ghép báo cáo Word & Slide:**
   - Copy nội dung từ 3 file: `docs/frontend-guide.md` (Phần 1), `docs/backend-api.md` (Phần 2), `docs/deploy-report.md` (Phần 3).
   - Chèn đầy đủ ảnh chụp bằng chứng (giao diện Desktop/Mobile, Docker Compose 5 container + 4 volume, lỗi `503`/`403`/`404`, Kubernetes pods + self-healing, 4 DB Neon, web Heroku HTTPS và GitHub Actions CI xanh).
   - Nhớ ghi rõ phạm vi mô phỏng: tài xế mẫu tĩnh, quãng đường ước tính `1,25 × đường chim bay`, thanh toán trực tuyến là giả lập.
3. **Phân vai chạy thử demo 1–2 ngày trước 14/12:**
   - **Khôi (Phần 1):** Mở web demo đặt thử 1 chuyến tiền mặt (`cash`) + 1 chuyến giả lập (`demo`), thử case thiếu dữ liệu.
   - **Bình (Phần 2):** Giải thích luồng gọi API giữa Gateway → Ride → User / Driver / Payment và kết quả `npm test` (11/11).
   - **Sơn (Phần 3):** Trình bày triển khai Docker Compose, Kubernetes (`ConfigMap` + `self-healing`), Heroku (5 app) + Neon (4 DB Postgres), bảo mật `INTERNAL_TOKEN` và CI/CD GitHub Actions.
   - **Dự phòng ngày thi:** Để sẵn Docker Compose chạy trên laptop phòng trường hợp mạng phòng thi yếu.
