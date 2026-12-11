/*
 * SERVICE 1: USER & AUTH SERVICE (cổng 3001)
 * Quản lý khách hàng, đăng ký tài khoản (khách / tài xế chờ duyệt), đăng nhập và tra cứu phiên.
 */

function createUserRoutes(ctx) {
  const {
    crypto,
    store,
    HttpError,
    sendJson,
    requireAuth,
    callInternalService,
    hasControlChars,
    sanitizePublicUser,
    createUserAuthToken,
    hashPassword,
    verifyPassword,
    publicUser
  } = ctx;

  const VIETNAM_MOBILE_REGEX = /^0[35789]\d{8}$/;

  // Rate-limit nhẹ trong bộ nhớ cho các endpoint công khai dễ bị spam (đánh cắp mật khẩu,
  // tự tạo guest). Ngưỡng tính theo "số lần trong 60 giây" — phù hợp quy mô đồ án.
  const RATE_LIMIT_WINDOW_MS = 60_000;
  const LOGIN_RATE_LIMIT_MAX = Number(process.env.LOGIN_RATE_LIMIT_MAX || 20);
  const GUEST_RATE_LIMIT_MAX = Number(process.env.GUEST_RATE_LIMIT_MAX || 5);

  const loginAttempts = new Map(); // loginId -> { count, windowStart }
  const guestCreations = new Map(); // ip -> { count, windowStart }

  function hitRateLimit(buckets, key, maxPerMinute) {
    if (!key || maxPerMinute <= 0) return false;
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
      buckets.set(key, { count: 1, windowStart: now });
      // Dọn rác nhẹ: bỏ các bucket đã quá hạn khi map phình quá 5000 mục
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) {
          if (now - v.windowStart >= RATE_LIMIT_WINDOW_MS) buckets.delete(k);
        }
      }
      return false;
    }
    bucket.count += 1;
    return bucket.count > maxPerMinute;
  }

  function getIpOf(req) {
    const fwd = req.headers['x-forwarded-for'];
    const first = typeof fwd === 'string' ? fwd.split(',')[0].trim() : '';
    return first || req.socket?.remoteAddress || '';
  }

  function normalizeVietnamPhone(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.trim().replace(/[\s.-]+/g, '');
    if (cleaned.startsWith('+84') && cleaned.length >= 12) {
      return '0' + cleaned.slice(3);
    }
    if (cleaned.startsWith('84') && cleaned.length === 11) {
      return '0' + cleaned.slice(2);
    }
    return cleaned;
  }

  async function fetchDriverProfile(driverId, requestId) {
    if (!driverId) return null;
    try {
      return await callInternalService(
        'driver',
        '/drivers/' + encodeURIComponent(driverId),
        'GET',
        undefined,
        undefined,
        requestId
      );
    } catch {
      return null;
    }
  }

  async function handleCreateGuestUser(req, res, body, requestId) {
    // Chỉ giữ lại luồng khách vãng lai cho lời gọi nội bộ; qua Gateway luôn 403 vì
    // endpoint công khai không xác thực trước đây cho phép lấp đầy DB vô hạn.
    if (req.headers['x-via-gateway'] === '1' || req.headers.authorization) {
      throw new HttpError(403, 'Tính năng khách vãng lai đã bị tắt, vui lòng đăng ký tài khoản');
    }
    if (hitRateLimit(guestCreations, getIpOf(req), GUEST_RATE_LIMIT_MAX)) {
      throw new HttpError(429, 'Tạo khách vãng lai quá nhiều lần, vui lòng thử lại sau');
    }
    const rawName = typeof body === 'object' && body !== null ? body.name : undefined;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 80 || hasControlChars(name)) {
      throw new HttpError(400, 'Vui lòng nhập tên hợp lệ');
    }
    const user = await store.insert({
      id: crypto.randomUUID(),
      name,
      role: 'customer'
    });
    sendJson(res, 200, publicUser(user), requestId);
    return true;
  }

  async function handleGetUserById(req, res, userId, viaGateway, requestId) {
    const user = await store.findById(userId);
    if (!user) throw new HttpError(404, 'Không tìm thấy người dùng');

    if (viaGateway) {
      if (req.headers.authorization) {
        const actor = requireAuth(req);
        if (actor.role !== 'admin' && actor.id !== userId) {
          throw new HttpError(403, 'Bạn không có quyền xem thông tin người dùng khác');
        }
        sendJson(res, 200, publicUser(user), requestId);
      } else {
        // Không lộ số điện thoại nếu truy cập qua Gateway mà chưa đăng nhập
        sendJson(res, 200, sanitizePublicUser(user), requestId);
      }
      return true;
    }

    sendJson(res, 200, publicUser(user), requestId);
    return true;
  }

  async function handleRegister(res, body, requestId) {
    const role = typeof body.role === 'string' ? body.role.trim() : 'customer';
    if (role === 'admin') {
      throw new HttpError(403, 'Không thể tự đăng ký tài khoản quản trị');
    }
    if (!['customer', 'driver'].includes(role)) {
      throw new HttpError(400, 'Vai trò không hợp lệ');
    }

    const userName = typeof body.name === 'string' ? body.name.trim() : '';
    const phone = normalizeVietnamPhone(body.phone);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!userName || userName.length > 80 || hasControlChars(userName)) {
      throw new HttpError(400, 'Vui lòng nhập tên từ 1 đến 80 ký tự');
    }
    if (!VIETNAM_MOBILE_REGEX.test(phone)) {
      throw new HttpError(400, 'Số điện thoại không hợp lệ (10 chữ số, đầu số 03/05/07/08/09 hoặc +84)');
    }
    if (password.length < 6 || password.length > 100) {
      throw new HttpError(400, 'Mật khẩu phải từ 6 ký tự trở lên');
    }

    const existing = await store.findByField('phone', phone);
    if (existing) {
      throw new HttpError(409, 'Số điện thoại này đã được đăng ký');
    }

    let driver = null;
    if (role === 'driver') {
      const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
      const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
      if (
        !vehicle ||
        vehicle.length > 60 ||
        hasControlChars(vehicle) ||
        plate.length < 3 ||
        plate.length > 24 ||
        hasControlChars(plate)
      ) {
        throw new HttpError(400, 'Tài xế phải nhập đầy đủ tên xe và biển số hợp lệ');
      }
      driver = await callInternalService(
        'driver',
        '/drivers',
        'POST',
        { name: userName, vehicle, plate, lat: body.lat, lng: body.lng },
        undefined,
        requestId
      );
    }

    const newUser = {
      id: crypto.randomUUID(),
      name: userName,
      phone,
      role,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString()
    };
    if (driver) newUser.driverId = driver.id;

    const user = await store.insert(newUser);
    const result = { token: createUserAuthToken(user), user: publicUser(user) };
    if (driver) result.driver = driver;
    sendJson(res, 201, result, requestId);
    return true;
  }

  async function handleLogin(res, body, requestId, req) {
    const loginId =
      (typeof body.username === 'string' && body.username.trim()) ||
      (typeof body.phone === 'string' && body.phone.trim()) ||
      '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!loginId || !password) {
      throw new HttpError(400, 'Vui lòng nhập số điện thoại hoặc tài khoản và mật khẩu');
    }

    // Rate-limit theo tài khoản bị thử + theo IP: chặn dò mật khẩu tự động
    const key = loginId.toLowerCase();
    if (
      hitRateLimit(loginAttempts, 'acct:' + key, LOGIN_RATE_LIMIT_MAX) ||
      hitRateLimit(loginAttempts, 'ip:' + getIpOf(req), LOGIN_RATE_LIMIT_MAX * 5)
    ) {
      throw new HttpError(429, 'Bạn đã thử đăng nhập quá nhiều lần, vui lòng chờ một phút');
    }

    // Anti timing-attack: khi SĐT không tồn tại, vẫn chạy băm scrypt với salt giả để
    // thời gian phản hồi "không tồn tại" và "sai mật khẩu" như nhau.
    const DUMMY_HASH = 'cloudride-dummy-salt-0123456789abcdef:00';
    let user = await store.findByField('phone', loginId);
    if (!user) user = await store.findByField('username', loginId);
    if (!user) {
      const normalizedPhone = normalizeVietnamPhone(loginId);
      if (VIETNAM_MOBILE_REGEX.test(normalizedPhone)) {
        user = await store.findByField('phone', normalizedPhone);
      }
    }
    const passwordOk = await verifyPassword(password, user?.passwordHash || DUMMY_HASH);
    if (!user || !passwordOk) {
      throw new HttpError(401, 'Số điện thoại, tài khoản hoặc mật khẩu chưa đúng');
    }

    const driver = await fetchDriverProfile(user.driverId, requestId);
    const result = { token: createUserAuthToken(user), user: publicUser(user) };
    if (driver) result.driver = driver;
    sendJson(res, 200, result, requestId);
    return true;
  }

  async function handleGetMe(req, res, requestId) {
    const claims = requireAuth(req);
    const user = await store.findById(claims.id);
    if (!user) throw new HttpError(404, 'Không tìm thấy người dùng');

    const driver = await fetchDriverProfile(user.driverId, requestId);
    sendJson(res, 200, { user: publicUser(user), driver }, requestId);
    return true;
  }

  return async function handleUserRoutes(req, res, requestUrl, parts, body, requestId) {
    const viaGateway = req.headers['x-via-gateway'] === '1';

    if (req.method === 'POST' && requestUrl.pathname === '/users') {
      return await handleCreateGuestUser(req, res, body, requestId);
    }
    if (req.method === 'GET' && parts[0] === 'users' && parts[1]) {
      return await handleGetUserById(req, res, parts[1], viaGateway, requestId);
    }
    if (req.method === 'POST' && requestUrl.pathname === '/auth/register') {
      return await handleRegister(res, body, requestId);
    }
    if (req.method === 'POST' && requestUrl.pathname === '/auth/login') {
      return await handleLogin(res, body, requestId, req);
    }
    if (req.method === 'GET' && requestUrl.pathname === '/auth/me') {
      return await handleGetMe(req, res, requestId);
    }

    return false;
  };
}

module.exports = { createUserRoutes };
