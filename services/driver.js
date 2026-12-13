/*
 * SERVICE 2: DRIVER SERVICE (cổng 3002)
 * Quản lý hồ sơ tài xế, trạng thái duyệt (pending/approved/rejected/locked),
 * trạng thái Online/Offline và tọa độ vị trí kèm delay đồng bộ 5 giây.
 */

function createDriverRoutes(ctx) {
  const {
    store,
    HttpError,
    sendJson,
    requireAuth,
    callInternalService,
    hasControlChars,
    normalizePlate,
    normalizeDriver,
    isValidPoint,
    constants: { DRIVER_LOCATION_COOLDOWN_MS }
  } = ctx;

  const changingDriverState = new Set();
  const defaultPin = { lat: 10.775, lng: 106.7 };

  // isOnline trong kho là lựa chọn nhận chuyến. Chỉ tính tài xế có ít nhất
  // một tab còn liên lạc. Khởi động lại Driver không làm xe cũ tự xuất hiện.
  const presenceTtl = Number(process.env.DRIVER_PRESENCE_TTL_MS) || 75000;
  const driverTabs = new Map();

  function liveProfile(record) {
    const driver = normalizeDriver(record);
    if (!driver?.isOnline) return driver;
    const tabs = driverTabs.get(driver.id);
    const online = tabs && [...tabs.values()].some(tab => tab.active && tab.expiresAt > Date.now());
    return { ...driver, isOnline: Boolean(online) };
  }

  function handlePresence(req, res, driverId, body, requestId) {
    const actor = requireAuth(req, ['driver']);
    if (actor.driverId !== driverId) throw new HttpError(403, 'Chỉ được cập nhật kết nối của chính mình');
    const { tabId, active } = body;
    if (typeof tabId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(tabId) || typeof active !== 'boolean') {
      throw new HttpError(400, 'Thông tin kết nối không hợp lệ');
    }
    const tabs = driverTabs.get(driverId) || new Map();
    const previous = tabs.get(tabId);
    // Giữ dấu đóng tạm thời để gói tin đến trễ không mở lại tab cũ.
    if (previous?.active === false) return sendJson(res, 200, { active: false }, requestId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      tabs.delete(tabId);
      if (!tabs.size) driverTabs.delete(driverId);
    }, presenceTtl);
    timer.unref();
    tabs.set(tabId, { active, timer, expiresAt: Date.now() + presenceTtl });
    driverTabs.set(driverId, tabs);
    return sendJson(res, 200, { active }, requestId);
  }

  // Che thông tin riêng tư của tài xế khi trả về cho người lạ qua Gateway:
  // không tọa độ GPS, không biển số, không mốc thời gian định vị.
  function sanitizeDriverPublic(driver) {
    if (!driver) return null;
    const { lat: _lat, lng: _lng, plate: _plate, locationUpdatedAt: _lu, locationCooldownUntil: _lc, ...safe } = driver;
    return safe;
  }

  function tryRequireAuth(req) {
    try {
      return requireAuth(req);
    } catch {
      return null;
    }
  }

  function assertValidVehicleAndPlate(vehicle, plate, message) {
    if (
      !vehicle ||
      vehicle.length > 60 ||
      hasControlChars(vehicle) ||
      plate.length < 3 ||
      plate.length > 24 ||
      hasControlChars(plate)
    ) {
      throw new HttpError(400, message);
    }
  }

  async function saveDriverState(driverId, requestId, requireIdle, update) {
    if (changingDriverState.has(driverId)) {
      throw new HttpError(409, 'Trạng thái tài xế đang được cập nhật');
    }
    // Trong khi hỏi Ride và lưu thay đổi, chưa cho phép nhận thêm chuyến.
    changingDriverState.add(driverId);
    try {
      if (requireIdle) {
        const state = await callInternalService(
          'ride',
          '/rides?driverId=' + encodeURIComponent(driverId) + '&busyOnly=1',
          'GET',
          undefined,
          undefined,
          requestId
        );
        if (state.busy !== false) {
          throw new HttpError(409, 'Tài xế đang nhận hoặc thực hiện chuyến. Vui lòng kết thúc chuyến trước.');
        }
      }
      return await store.update(driverId, update);
    } finally {
      changingDriverState.delete(driverId);
    }
  }

  async function handleListDrivers(req, res, requestUrl, requestId) {
    const allDrivers = (await store.list()).map(liveProfile);
    if (requestUrl.searchParams.get('includeAll') === '1') {
      requireAuth(req, ['admin']);
      // Hồ sơ đăng ký qua web có ghim khởi tạo để mở bản đồ. Ghim này
      // chưa phải vị trí do tài xế cung cấp, kể cả với hồ sơ cũ.
      const profiles = allDrivers.map(driver => {
        const initialPin = driver.createdAt && !driver.locationUpdatedAt &&
          driver.lat === defaultPin.lat && driver.lng === defaultPin.lng;
        return initialPin ? { ...driver, lat: null, lng: null } : driver;
      });
      sendJson(res, 200, profiles, requestId);
      return true;
    }

    const approved = allDrivers.filter(driver => driver.approvalStatus === 'approved');
    const result =
      requestUrl.searchParams.get('onlineOnly') === '1'
        ? approved.filter(driver => driver.isOnline)
        : approved;

    // Qua Gateway: ai chưa đăng nhập đúng quyền chỉ thấy hồ sơ công khai (không GPS/biển số).
    // Lời gọi nội bộ (ride service điều phối, không header Authorization) giữ nguyên tọa độ.
    if (req.headers['x-via-gateway'] === '1') {
      const viewer = req.headers.authorization ? tryRequireAuth(req) : null;
      const canSeeAll = viewer?.role === 'admin';
      const payload = canSeeAll ? result : result.map(sanitizeDriverPublic);
      sendJson(res, 200, payload, requestId);
      return true;
    }

    sendJson(res, 200, result, requestId);
    return true;
  }

  async function handleGetDriver(req, res, driverId, requestId) {
    const driver = liveProfile(await store.findById(driverId));
    if (!driver) throw new HttpError(404, 'Không tìm thấy tài xế');

    // Qua Gateway: kiểm tra quyền trước khi trả tọa độ GPS. Người lạ (không token hoặc
    // khách hàng không có chuyến nào với tài xế này) chỉ nhận hồ sơ công khai không GPS.
    // Lời gọi nội bộ từ Ride/User service (không qua Gateway, không token người dùng)
    // được giữ nguyên đầy đủ vì đã được bảo vệ bởi INTERNAL_TOKEN.
    if (req.headers['x-via-gateway'] === '1') {
      const viewer = req.headers.authorization ? tryRequireAuth(req) : null;
      const allowed =
        viewer && (viewer.role === 'admin' || (viewer.role === 'driver' && viewer.driverId === driverId));
      sendJson(res, 200, allowed ? driver : sanitizeDriverPublic(driver), requestId);
      return true;
    }

    sendJson(res, 200, driver, requestId);
    return true;
  }

  async function handleCreateDriver(req, res, body, viaGateway, requestId) {
    if (viaGateway) requireAuth(req, ['admin']);

    const driverName = typeof body.name === 'string' ? body.name.trim() : '';
    const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
    const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
    if (!driverName || driverName.length > 80 || hasControlChars(driverName)) {
      throw new HttpError(400, 'Thông tin tài xế không hợp lệ');
    }
    assertValidVehicleAndPlate(vehicle, plate, 'Thông tin tài xế không hợp lệ');

    const existingDrivers = await store.list();
    const targetPlate = normalizePlate(plate);
    if (existingDrivers.some(driver => normalizePlate(driver.plate) === targetPlate)) {
      throw new HttpError(409, 'Biển số xe này đã được đăng ký');
    }

    const hasCoords = isValidPoint({ lat: body.lat, lng: body.lng });
    const created = await store.insert({
      name: driverName,
      vehicle,
      plate,
      lat: hasCoords ? body.lat : defaultPin.lat,
      lng: hasCoords ? body.lng : defaultPin.lng,
      locationUpdatedAt: hasCoords ? new Date().toISOString() : null,
      approvalStatus: 'pending',
      isOnline: false,
      createdAt: new Date().toISOString()
    });
    sendJson(res, 201, normalizeDriver(created), requestId);
    return true;
  }

  async function handleUpdateAvailability(req, res, driverId, body, requestId) {
    const actor = requireAuth(req, ['driver', 'admin']);
    if (actor.role !== 'admin' && actor.driverId !== driverId) {
      throw new HttpError(403, 'Bạn chỉ được đổi trạng thái trực tuyến của chính mình');
    }
    if (typeof body.isOnline !== 'boolean') {
      throw new HttpError(400, 'Trạng thái trực tuyến không hợp lệ');
    }

    const existing = normalizeDriver(await store.findById(driverId));
    if (!existing) throw new HttpError(404, 'Không tìm thấy tài xế');
    if (existing.approvalStatus !== 'approved') {
      throw new HttpError(403, 'Chỉ tài xế đã được duyệt mới có thể bật trực tuyến');
    }

    const updated = await saveDriverState(driverId, requestId, !body.isOnline, current => {
      if (normalizeDriver(current).approvalStatus !== 'approved') {
        throw new HttpError(403, 'Tài xế chưa được duyệt hoặc đang bị khóa');
      }
      return { ...current, isOnline: body.isOnline, availabilityUpdatedAt: new Date().toISOString() };
    });
    sendJson(res, 200, liveProfile(updated), requestId);
    return true;
  }

  async function handleUpdateApprovalStatus(req, res, driverId, body, requestId) {
    requireAuth(req, ['admin']);
    const rawStatus = body.approvalStatus || body.status;
    const nextStatus = typeof rawStatus === 'string' ? rawStatus.trim() : '';
    if (!['approved', 'locked', 'pending', 'rejected'].includes(nextStatus)) {
      throw new HttpError(400, 'Trạng thái duyệt tài xế không hợp lệ');
    }

    const updated = await saveDriverState(driverId, requestId, nextStatus !== 'approved', current => {
      const next = {
        ...current,
        approvalStatus: nextStatus,
        updatedAt: new Date().toISOString()
      };
      if (['locked', 'rejected', 'pending'].includes(nextStatus)) {
        next.isOnline = false;
      } else if (nextStatus === 'approved' && typeof current.isOnline !== 'boolean') {
        next.isOnline = true;
      }

      if (nextStatus === 'rejected') {
        next.note =
          typeof body.note === 'string' && body.note.trim()
            ? body.note.trim().slice(0, 160)
            : 'Hồ sơ chưa đạt yêu cầu, vui lòng cập nhật và nộp lại';
      } else if (nextStatus === 'approved') {
        delete next.note;
      } else if (typeof body.note === 'string' && body.note.trim()) {
        next.note = body.note.trim().slice(0, 160);
      }
      return next;
    });
    if (!updated) throw new HttpError(404, 'Không tìm thấy tài xế');
    sendJson(res, 200, liveProfile(updated), requestId);
    return true;
  }

  async function handleResubmit(req, res, driverId, body, requestId) {
    const actor = requireAuth(req, ['driver']);
    if (actor.driverId !== driverId) {
      throw new HttpError(403, 'Bạn chỉ được nộp lại hồ sơ của chính mình');
    }

    const existing = normalizeDriver(await store.findById(driverId));
    if (!existing) throw new HttpError(404, 'Không tìm thấy tài xế');
    if (existing.approvalStatus !== 'rejected') {
      throw new HttpError(400, 'Chỉ hồ sơ bị từ chối mới có thể nộp lại');
    }

    const vehicle = typeof body.vehicle === 'string' ? body.vehicle.trim() : '';
    const plate = typeof body.plate === 'string' ? body.plate.trim() : '';
    assertValidVehicleAndPlate(vehicle, plate, 'Vui lòng nhập tên xe và biển số hợp lệ để nộp lại');

    const existingDrivers = await store.list();
    const targetPlate = normalizePlate(plate);
    if (existingDrivers.some(d => d.id !== driverId && normalizePlate(d.plate) === targetPlate)) {
      throw new HttpError(409, 'Biển số xe này đã được tài xế khác đăng ký');
    }

    const updated = await store.update(driverId, current => {
      const next = {
        ...current,
        vehicle,
        plate,
        approvalStatus: 'pending',
        isOnline: false,
        resubmittedAt: new Date().toISOString()
      };
      delete next.note;
      return next;
    });
    sendJson(res, 200, liveProfile(updated), requestId);
    return true;
  }

  async function handleUpdateLocation(req, res, driverId, body, requestId) {
    const actor = requireAuth(req, ['driver', 'admin']);
    if (actor.role !== 'admin' && actor.driverId !== driverId) {
      throw new HttpError(403, 'Bạn chỉ được cập nhật vị trí của chính mình');
    }

    const existing = normalizeDriver(await store.findById(driverId));
    if (!existing) throw new HttpError(404, 'Không tìm thấy tài xế');
    if (actor.role === 'driver' && existing.approvalStatus !== 'approved') {
      throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
    }
    if (!isValidPoint(body)) {
      throw new HttpError(400, 'Tọa độ tài xế không hợp lệ');
    }

    // Khi đã nhận chuyến, Ride mô phỏng vị trí theo tuyến. Không cho kéo
    // ghim đổi điểm xuất phát trong lúc tính đường hoặc đang chở khách.
    const updated = await saveDriverState(driverId, requestId, true, current => {
      if (actor.role === 'driver' && normalizeDriver(current).approvalStatus !== 'approved') {
        throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
      }
      const nowMs = Date.now();
      return {
        ...current,
        lat: body.lat,
        lng: body.lng,
        locationUpdatedAt: new Date(nowMs).toISOString(),
        locationCooldownUntil:
          DRIVER_LOCATION_COOLDOWN_MS > 0
            ? new Date(nowMs + DRIVER_LOCATION_COOLDOWN_MS).toISOString()
            : null
      };
    });
    sendJson(res, 200, liveProfile(updated), requestId);
    return true;
  }

  async function handleDemoSpawn(res, body, viaGateway, requestId) {
    if (viaGateway) throw new HttpError(403, 'Truy cập bị từ chối');
    if (!isValidPoint(body.pickup) || !Array.isArray(body.driverIds) || !body.driverIds.length) {
      throw new HttpError(400, 'Dữ liệu điều phối tài xế demo không hợp lệ');
    }

    const clamp = (val, min, max) => Math.min(max, Math.max(min, val));
    const offsets = [
      { dLat: 0.0075, dLng: 0.008 },
      { dLat: -0.011, dLng: -0.012 }
    ];
    const targetIds = body.driverIds.filter(id => typeof id === 'string' && id.trim()).slice(0, 2);
    const spawned = [];

    for (let i = 0; i < targetIds.length; i++) {
      const driverId = targetIds[i];
      const existing = liveProfile(await store.findById(driverId));
      if (!existing || existing.approvalStatus !== 'approved' || !existing.isOnline) continue;

      const offset = offsets[i % offsets.length];
      const nextLat = Number(clamp(body.pickup.lat + offset.dLat, -89.9, 89.9).toFixed(6));
      const nextLng = Number(clamp(body.pickup.lng + offset.dLng, -179.9, 179.9).toFixed(6));
      try {
        const updated = await saveDriverState(driverId, requestId, true, current => {
          const driver = liveProfile(current);
          if (!driver.isOnline || driver.approvalStatus !== 'approved') {
            throw new HttpError(409, 'Tài xế không còn sẵn sàng');
          }
          return {
            ...current,
            lat: nextLat,
            lng: nextLng,
            locationUpdatedAt: new Date().toISOString(),
            locationCooldownUntil: null
          };
        });
        if (updated) spawned.push(liveProfile(updated));
      } catch (error) {
        // Tài xế vừa nhận chuyến hoặc đổi trạng thái thì xét người tiếp theo.
        if (error.status !== 409) throw error;
      }
    }

    sendJson(res, 200, spawned, requestId);
    return true;
  }

  return async function handleDriverRoutes(req, res, requestUrl, parts, body, requestId) {
    const viaGateway = req.headers['x-via-gateway'] === '1';

    if (req.method === 'GET' && requestUrl.pathname === '/drivers') {
      return await handleListDrivers(req, res, requestUrl, requestId);
    }
    if (req.method === 'GET' && parts[0] === 'drivers' && parts[1] && !parts[2]) {
      if (!viaGateway && requestUrl.searchParams.get('forOffer') === '1' && changingDriverState.has(parts[1])) {
        throw new HttpError(409, 'Trạng thái tài xế đang được cập nhật');
      }
      return await handleGetDriver(req, res, parts[1], requestId);
    }
    if (req.method === 'POST' && requestUrl.pathname === '/drivers') {
      return await handleCreateDriver(req, res, body, viaGateway, requestId);
    }
    if (req.method === 'POST' && parts[0] === 'drivers' && parts[1] && parts[2] === 'presence') {
      handlePresence(req, res, parts[1], body, requestId);
      return true;
    }
    if (req.method === 'PATCH' && parts[0] === 'drivers' && parts[1] && parts[2] === 'availability') {
      return await handleUpdateAvailability(req, res, parts[1], body, requestId);
    }
    if (req.method === 'PATCH' && parts[0] === 'drivers' && parts[1] && parts[2] === 'status') {
      return await handleUpdateApprovalStatus(req, res, parts[1], body, requestId);
    }
    if (req.method === 'POST' && parts[0] === 'drivers' && parts[1] && parts[2] === 'resubmit') {
      return await handleResubmit(req, res, parts[1], body, requestId);
    }
    if (req.method === 'PATCH' && parts[0] === 'drivers' && parts[1] && parts[2] === 'location') {
      return await handleUpdateLocation(req, res, parts[1], body, requestId);
    }
    if (req.method === 'POST' && requestUrl.pathname === '/drivers/demo-spawn') {
      return await handleDemoSpawn(res, body, viaGateway, requestId);
    }

    return false;
  };
}

module.exports = { createDriverRoutes };
