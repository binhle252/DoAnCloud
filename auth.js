/*
 * FILE NÀY LÀM GÌ?
 *   Cung cấp các hàm bảo mật tài khoản bằng thư viện `crypto` có sẵn của Node.js
 *   (không cần cài thêm gói bên ngoài):
 *     1. hashPassword / verifyPassword : Băm và kiểm tra mật khẩu an toàn.
 *     2. signToken / verifyToken       : Tạo và xác thực thẻ đăng nhập (Bearer Token).
 *     3. publicUser                    : Xóa trường `passwordHash` trước khi gửi về trình duyệt.
 */

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);

// Khóa bí mật dùng để ký Token đăng nhập: CHỈ đọc từ biến môi trường AUTH_SECRET.
// Không còn fallback về INTERNAL_TOKEN hay chuỗi hardcode công khai — nếu thiếu biến,
// sinh khóa ngẫu nhiên cho phiên này (token không thể giả mạo, nhưng sẽ hết hiệu lực khi
// khởi động lại và các dịch vụ phải CHUNG một AUTH_SECRET để xác thực chéo với nhau).
let AUTH_SECRET = (process.env.AUTH_SECRET || '').trim();
if (!AUTH_SECRET) {
  AUTH_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn(
    '[auth] AUTH_SECRET chưa đặt -> dùng khóa ngẫu nhiên chỉ tồn tại trong phiên này. ' +
      'Các dịch vụ cần chung một AUTH_SECRET (npm start tự sinh chung; Docker/Heroku phải đặt biến môi trường).'
  );
}

// ==================== 1. BĂM & KIỂM TRA MẬT KHẨU ====================

/**
 * Băm mật khẩu bằng thuật toán scrypt kèm chuỗi ngẫu nhiên `salt`.
 * Nhờ có `salt` riêng cho mỗi người dùng, hai người đặt cùng mật khẩu "123456"
 * vẫn tạo ra hai chuỗi băm hoàn toàn khác nhau trong cơ sở dữ liệu.
 * Kết quả trả về có dạng: "<salt>:<chuoi_bam_hex>"
 */
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

/**
 * Kiểm tra mật khẩu người dùng vừa nhập có khớp với chuỗi "<salt>:<hex>" đã lưu không.
 * Dùng `scrypt` bất đồng bộ (không chặn event loop khi nhiều người đăng nhập cùng lúc)
 * và `timingSafeEqual` để so sánh trong thời gian cố định, tránh bị dò từng ký tự.
 */
async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;

  const actualBuf = await scryptAsync(String(password), salt, 32);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

// ==================== 2. TẠO & XÁC THỰC BEARER TOKEN ====================

/**
 * Tạo Token đăng nhập dạng "<du_lieu_base64url>.<chu_ky_hmac>" (tương tự JWT).
 * Mặc định token có hạn sử dụng 7 ngày (`ttlMs`).
 */
function signToken(payload, ttlMs = 7 * 24 * 3600 * 1000) {
  // Không tái sử dụng phiên đăng nhập phát hành trước khi đổi ID tài khoản.
  const claims = { ...payload, version: 2, exp: Date.now() + ttlMs };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Đọc header "Authorization: Bearer <token>", kiểm tra chữ ký và hạn sử dụng.
 * Trả về thông tin người dùng (claims) nếu hợp lệ, ngược lại trả về `null`.
 */
function verifyToken(authHeader) {
  if (typeof authHeader !== 'string') return null;

  // Tách lấy phần <token> đứng sau chữ "Bearer "
  const match = authHeader.trim().match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;

  const parts = match[1].split('.');
  if (parts.length !== 2) return null;

  const [body, sig] = parts;
  // Tính lại chữ ký từ phần body bằng AUTH_SECRET để kiểm tra token có bị sửa trộm không
  const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    // Từ chối nếu thiếu id hoặc token đã quá hạn `exp`
    if (claims?.version !== 2 || typeof claims.id !== 'string' || !Number.isFinite(claims.exp) || claims.exp <= Date.now()) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

// ==================== 3. LỌC THÔNG TIN NHẠY CẢM ====================

/**
 * Loại bỏ trường `passwordHash` trước khi trả thông tin tài khoản qua API.
 */
function publicUser(user) {
  if (!user) return null;
  const { passwordHash: _ignored, ...safe } = user;
  return safe;
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  publicUser
};
