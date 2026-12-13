const { isIP } = require('node:net');

// CloudRide chỉ nhận đường dẫn trên chính máy chủ, không nhận URL trỏ sang host khác.
function parseRequestUrl(target) {
  if (!target?.startsWith('/') || target.startsWith('//') || target.includes('\\')) return null;
  try {
    return new URL(target, 'http://localhost');
  } catch {
    return null;
  }
}

function gatewayClientIp(req) {
  // Heroku Router nối IP nó quan sát được vào cuối danh sách. Khi chạy trực tiếp
  // trên máy hoặc bằng Compose, bỏ qua mọi header IP do trình duyệt gửi.
  if (process.env.DYNO) {
    const ip = req.headers['x-forwarded-for']?.split(',').pop().trim();
    if (isIP(ip)) return ip;
  }
  return req.socket.remoteAddress;
}

// Mỗi bộ đếm có hạn mức riêng, lưu trong tiến trình và tự hết hạn sau một phút.
function createRateLimit(setting, fallback) {
  const configured = Number(setting);
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : fallback;
  const buckets = new Map();
  return function exceeded(key) {
    const now = Date.now();
    const bucket = buckets.get(key);
    if (bucket && now < bucket.until) {
      if (bucket.count >= limit) return true;
      bucket.count += 1;
      return false;
    }
    // Map giữ thứ tự chèn. Với cửa sổ cố định, bản ghi cũ nhất hết hạn trước.
    for (const [id, item] of buckets) {
      if (item.until > now) break;
      buckets.delete(id);
    }
    buckets.set(key, { count: 1, until: now + 60000 });
    return false;
  };
}

module.exports = { parseRequestUrl, gatewayClientIp, createRateLimit };
