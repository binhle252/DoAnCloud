/*
 * SERVICE 4: RIDE SERVICE (cổng 3004)
 * Báo giá OSRM, điều phối broadcast (ai nhận trước được trước), giới hạn bán kính,
 * lazy timeout, Eventual Consistency và ghi Event Log phân tán thật.
 */

function createRideRoutes(ctx) {
  const {
    store,
    HttpError,
    sendJson,
    requireAuth,
    callInternalService,
    sanitizeDriverForRide,
    createEventRecord,
    isValidPoint,
    isSamePoint,
    calculateQuoteFromRoute,
    calculateDistanceKm,
    routeService,
    computeSimulatedDriverPos,
    resolveDriversMap,
    inFlightRideUpdates,
    constants: {
      RIDE_TRANSITIONS,
      ACTIVE_RIDE_STATUSES,
      DRIVER_BUSY_STATUSES,
      OFFER_TIMEOUT_MS,
      DEMO_AUTO_ACCEPT,
      DEMO_AUTO_ACCEPT_DELAY_MS,
      MAX_RIDE_DISTANCE_KM,
      MAX_DRIVER_MATCH_RADIUS_KM,
      DEMO_SPAWN
    }
  } = ctx;

  // Hai yêu cầu có thể liên quan đến cùng một người nhưng có mã chuyến khác nhau.
  // Mỗi khóa chỉ có hiệu lực trong tiến trình Ride đang xử lý yêu cầu.
  const singleActiveRide = process.env.SINGLE_ACTIVE_RIDE !== '0';
  const bookingCustomers = new Set();
  const assigningDrivers = new Set();
  const preparingOffers = new Set();
  const noDriversMessage = `Hiện tại không có tài xế gần khu vực bạn đặt (bán kính ${MAX_DRIVER_MATCH_RADIUS_KM} km).`;

  function cleanAddress(value) {
    if (typeof value !== 'string') return '';
    const label = value.trim().replace(/\s+/g, ' ');
    if (['Đang xác định địa chỉ…', 'Vị trí đã chọn trên bản đồ'].includes(label)) return '';
    return label.slice(0, 200);
  }

  function getBusyDriverIds(rides, excludeRideId = null) {
    return new Set(
      rides
        .filter(r => (!excludeRideId || r.id !== excludeRideId) && DRIVER_BUSY_STATUSES.has(r.status) && r.driverId)
        .map(r => r.driverId)
    );
  }

  function isNearPickup(driver, pickup) {
    return calculateDistanceKm(driver, pickup) <= MAX_DRIVER_MATCH_RADIUS_KM;
  }

  function offerExpired(ride) {
    return Date.parse(ride.offerExpiresAt) <= Date.now();
  }

  // Có thể mời cùng tài xế cho nhiều chuyến gần nhau, nhưng chế độ demo
  // không được chuyển xe sang vùng khác trong lúc khách đang chờ.
  function matchDrivers(drivers, rides, pickup) {
    const busy = getBusyDriverIds(rides);
    const reserved = new Set();
    for (const offer of preparingOffers) {
      for (const id of offer.driverIds) {
        reserved.add(id);
        if (offer.moving) busy.add(id);
      }
    }
    const idle = drivers.filter(d => !busy.has(d.id) && !assigningDrivers.has(d.id));
    const nearby = idle.filter(d => isNearPickup(d, pickup));
    if (nearby.length || !DEMO_SPAWN) return { nearby, spawnIds: [] };

    const open = rides.filter(r => r.status === 'SEARCHING' && !offerExpired(r));
    const spawnIds = idle
      .filter(d => !reserved.has(d.id) && !open.some(r =>
        !r.rejectedDriverIds?.includes(d.id) && isNearPickup(d, r.pickup)
      ))
      .slice(0, 2)
      .map(d => d.id);
    return { nearby, spawnIds };
  }

  // Event Log là dữ liệu quan trắc nội bộ (liệt kê từng lần gọi liên dịch vụ, x-request-id):
  // chỉ trả về cho Admin. Khách/tài xế nhận bản sao đã bỏ trường `events`.
  function buildRideResponse(ride, assignedDriver, offeredDriver = null, viewerRole = null) {
    const payload = {
      ...ride,
      driver: ride.driverId ? sanitizeDriverForRide(assignedDriver) : null,
      offeredDriver: !ride.driverId && ride.offeredDriverId ? sanitizeDriverForRide(offeredDriver) : null,
      simulatedDriverPos: computeSimulatedDriverPos(ride, assignedDriver || offeredDriver)
    };
    if (viewerRole !== 'admin') delete payload.events;
    return payload;
  }

  // Đồng bộ thanh toán sang Payment Service — nếu lỗi thì ghi cờ `paymentSyncPending` (Eventual Consistency)
  async function syncPaymentForRideStatus(ride, targetRideStatus, events, reqId) {
    if (!ride.payment?.id) {
      return { payment: ride.payment, paymentSyncPending: false, paymentSyncError: null };
    }

    let desiredPaymentStatus = null;
    if (targetRideStatus === 'COMPLETED') {
      desiredPaymentStatus = 'CAPTURED';
    } else if (targetRideStatus === 'CANCELLED') {
      if (ride.payment.status === 'AUTHORIZED') desiredPaymentStatus = 'REFUNDED';
      else if (ride.payment.status === 'PENDING') desiredPaymentStatus = 'CANCELLED';
    }

    if (!desiredPaymentStatus || ride.payment.status === desiredPaymentStatus) {
      return { payment: ride.payment, paymentSyncPending: false, paymentSyncError: null };
    }

    try {
      const updatedPayment = await callInternalService(
        'payment',
        '/payments/' + encodeURIComponent(ride.payment.id),
        'PATCH',
        { status: desiredPaymentStatus },
        undefined,
        reqId,
        events,
        `PAYMENT_${desiredPaymentStatus}`
      );
      return { payment: updatedPayment, paymentSyncPending: false, paymentSyncError: null };
    } catch (err) {
      return {
        payment: ride.payment,
        paymentSyncPending: true,
        paymentSyncError: err.message || 'Payment Service tạm thời không khả dụng'
      };
    }
  }

  async function getDriverForOffer(ride, driverId, requestId, events, action) {
    const driver = await callInternalService(
      'driver',
      '/drivers/' + encodeURIComponent(driverId) + '?forOffer=1',
      'GET',
      undefined,
      undefined,
      requestId,
      events,
      action === 'auto' ? 'CHECK_DRIVER_AUTO_ACCEPT' : 'VERIFY_DRIVER_RESPOND'
    );
    if (driver.approvalStatus !== 'approved') {
      throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
    }
    if (!driver.isOnline) {
      throw new HttpError(409, 'Tài xế đang ngoại tuyến (Offline), không thể nhận chuyến');
    }
    // Lời mời cũ không còn hiệu lực nếu tài xế đã rời vùng đón.
    if (!isNearPickup(driver, ride.pickup)) {
      throw new HttpError(403, 'Điểm đón nằm ngoài phạm vi nhận chuyến của bạn');
    }
    const cooldownUntilMs = Date.parse(driver.locationCooldownUntil || '');
    if (action !== 'reject' && Date.now() < cooldownUntilMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
      throw new HttpError(429, `Vừa đổi vị trí. Vui lòng chờ ${waitSec} giây để đồng bộ tọa độ trước khi nhận chuyến`);
    }
    return driver;
  }

  // Giữ khóa trước cả lúc hỏi Driver để không xen ngang việc tắt trực tuyến hoặc khóa hồ sơ.
  async function tryAssignDriver(ride, driverId, requestId, autoAccept = false) {
    if (assigningDrivers.has(driverId)) return null;
    assigningDrivers.add(driverId);
    try {
      const events = [...(ride.events || [])];
      const driver = autoAccept
        ? await getDriverForOffer(ride, driverId, requestId, events, 'auto').catch(() => null)
        : await getDriverForOffer(ride, driverId, requestId, events, 'accept');
      if (!driver) return null;
      const driverRides = await store.filterByField('driverId', driverId);
      if (driverRides.some(other => other.id !== ride.id && DRIVER_BUSY_STATUSES.has(other.status))) {
        return null;
      }

      const approachStarted = Date.now();
      const approachRoute = await routeService.getRoute(driver, ride.pickup);
      events.push(
        createEventRecord({
          requestId,
          source: autoAccept ? 'ride' : 'driver',
          target: 'ride',
          action: autoAccept ? 'AUTO_ACCEPTED_DEMO' : 'DRIVER_ACCEPTED',
          status: 200,
          durationMs: Date.now() - approachStarted,
          detail: autoAccept
            ? `Tự động gán tài xế ${driver.name} (DEMO_AUTO_ACCEPT=1)`
            : `${driver.name} chấp nhận chuyến đi (cách ${approachRoute.distanceKm} km, ~${approachRoute.durationMin} phút)`
        })
      );

      const updated = await store.update(ride.id, current => ({
        ...current,
        status: 'ASSIGNED',
        driverId: driver.id,
        offeredDriverId: null,
        assignedAt: new Date().toISOString(),
        approachRoute,
        events
      }));
      return { ride: updated, driver };
    } finally {
      assigningDrivers.delete(driverId);
    }
  }

  // Kiểm tra lazy timeout (mặc định 45 giây) và chế độ DEMO_AUTO_ACCEPT=1
  async function reconcileRideIfNeeded(ride, reqId) {
    if (!ride || ride.status !== 'SEARCHING') return ride;

    const now = Date.now();
    const createdMs = Date.parse(ride.createdAt || '');

    const shouldAutoAccept =
      DEMO_AUTO_ACCEPT &&
      ride.offeredDriverId &&
      Number.isFinite(createdMs) &&
      now - createdMs >= DEMO_AUTO_ACCEPT_DELAY_MS;
    if (!shouldAutoAccept && !offerExpired(ride)) return ride;
    if (inFlightRideUpdates.has(ride.id)) return ride;

    inFlightRideUpdates.add(ride.id);
    try {
      const fresh = await store.findById(ride.id);
      if (!fresh || fresh.status !== 'SEARCHING') return fresh;

      if (shouldAutoAccept && fresh.offeredDriverId && !offerExpired(fresh)) {
        const assigned = await tryAssignDriver(fresh, fresh.offeredDriverId, reqId, true);
        if (assigned) return assigned.ride;
      }

      if (!offerExpired(fresh)) return fresh;

      const events = [...(fresh.events || [])];
      const rejected = [...new Set([...(fresh.rejectedDriverIds || [])])];
      events.push(
        createEventRecord({
          requestId: reqId,
          source: 'ride',
          target: 'ride',
          action: 'AUTO_CANCELLED_NO_DRIVER',
          status: 200,
          durationMs: 0,
          detail: 'Hết thời gian chờ nhưng chưa có tài xế nhận chuyến'
        })
      );
      const syncResult = await syncPaymentForRideStatus(fresh, 'CANCELLED', events, reqId);
      return await store.update(fresh.id, current => ({
        ...current,
        status: 'CANCELLED',
        offeredDriverId: null,
        rejectedDriverIds: rejected,
        cancelledAt: new Date().toISOString(),
        cancelledBy: 'system',
        cancelReason: 'Không có tài xế nhận chuyến trong thời gian chờ',
        payment: syncResult.payment,
        paymentSyncPending: syncResult.paymentSyncPending,
        paymentSyncError: syncResult.paymentSyncError,
        events
      }));
    } finally {
      inFlightRideUpdates.delete(ride.id);
    }
  }

  // Khi 1 tài xế từ chối: giữ chuyến ở trạng thái SEARCHING nếu còn người khác trong bán kính, hoặc hủy nếu hết
  async function offerNextDriverOrCancel(ride, rejectedDriverId, reqId) {
    const events = [...(ride.events || [])];
    const rejected = [...new Set([...(ride.rejectedDriverIds || []), rejectedDriverId])];

    const onlineDrivers = await callInternalService(
      'driver',
      '/drivers?onlineOnly=1',
      'GET',
      undefined,
      undefined,
      reqId,
      events,
      'FIND_NEXT_ONLINE_DRIVER'
    );

    const busyIds = getBusyDriverIds(await store.list(), ride.id);
    const excludeDriverId = ride.passengerDriverId || null;
    const candidates = onlineDrivers
      .filter(
        driver =>
          !rejected.includes(driver.id) &&
          !busyIds.has(driver.id) &&
          (!excludeDriverId || driver.id !== excludeDriverId) &&
          isNearPickup(driver, ride.pickup)
      )
      .sort((a, b) => calculateDistanceKm(a, ride.pickup) - calculateDistanceKm(b, ride.pickup));

    if (candidates.length > 0) {
      const nextDriver = candidates[0];
      events.push(
        createEventRecord({
          requestId: reqId,
          source: 'driver',
          target: 'ride',
          action: 'DRIVER_REJECTED',
          status: 200,
          durationMs: 0,
          detail: `Tài xế ${rejectedDriverId} từ chối -> chuyến đi vẫn mở cho ${candidates.length} tài xế còn lại`
        })
      );
      return await store.update(ride.id, current => ({
        ...current,
        offeredDriverId: nextDriver.id,
        rejectedDriverIds: rejected,
        events
      }));
    }

    events.push(
      createEventRecord({
        requestId: reqId,
        source: 'ride',
        target: 'ride',
        action: 'NO_MORE_DRIVERS',
        status: 200,
        durationMs: 0,
        detail: 'Tất cả tài xế trực tuyến đều từ chối hoặc bận -> tự động hủy chuyến'
      })
    );
    const syncResult = await syncPaymentForRideStatus(ride, 'CANCELLED', events, reqId);
    return await store.update(ride.id, current => ({
      ...current,
      status: 'CANCELLED',
      offeredDriverId: null,
      rejectedDriverIds: rejected,
      cancelledAt: new Date().toISOString(),
      cancelledBy: 'system',
      cancelReason: 'Không có tài xế nhận chuyến',
      payment: syncResult.payment,
      paymentSyncPending: syncResult.paymentSyncPending,
      paymentSyncError: syncResult.paymentSyncError,
      events
    }));
  }

  async function getQuoteAvailability(pickup, distanceKm, requestId) {
    if (distanceKm > MAX_RIDE_DISTANCE_KM) {
      return {
        serviceable: false,
        unserviceableReason: `Quãng đường vượt quá giới hạn ${MAX_RIDE_DISTANCE_KM} km. Vui lòng chọn tuyến ngắn hơn.`,
        nearbyDriverCount: 0,
        demoSpawnWillTrigger: false
      };
    }

    const onlineDrivers = await callInternalService(
      'driver',
      '/drivers?onlineOnly=1',
      'GET',
      undefined,
      undefined,
      requestId
    ).catch(() => null);

    // Khi Driver Service chưa phản hồi, khách vẫn xem được giá và có thể thử đặt xe.
    if (!Array.isArray(onlineDrivers)) {
      return {
        serviceable: null,
        unserviceableReason: 'Không kiểm tra được tài xế trực tuyến lúc này. Bạn vẫn có thể thử đặt xe.',
        nearbyDriverCount: 0,
        demoSpawnWillTrigger: false
      };
    }

    const { nearby, spawnIds } = matchDrivers(onlineDrivers, await store.list(), pickup);
    const nearbyDriverCount = nearby.length;
    const demoSpawnWillTrigger = spawnIds.length > 0;

    if (nearbyDriverCount > 0 || demoSpawnWillTrigger) {
      return { serviceable: true, unserviceableReason: null, nearbyDriverCount, demoSpawnWillTrigger };
    }

    return {
      serviceable: false,
      unserviceableReason: noDriversMessage,
      nearbyDriverCount: 0,
      demoSpawnWillTrigger: false
    };
  }

  async function handleQuote(res, body, requestId) {
    const { pickup, destination } = body;
    if (!isValidPoint(pickup) || !isValidPoint(destination)) {
      throw new HttpError(400, 'Tọa độ không hợp lệ');
    }
    if (isSamePoint(pickup, destination)) {
      throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
    }

    const quote = await calculateQuoteFromRoute(pickup, destination);
    const availability = await getQuoteAvailability(pickup, quote.distanceKm, requestId);
    sendJson(
      res,
      200,
      {
        ...quote,
        ...availability,
        maxDistanceKm: MAX_RIDE_DISTANCE_KM,
        matchRadiusKm: MAX_DRIVER_MATCH_RADIUS_KM,
        demoSpawnEnabled: DEMO_SPAWN
      },
      requestId
    );
    return true;
  }

  async function handleCreateRide(req, res, body, requestId) {
    // Bắt buộc đăng nhập: không có token -> 401, không phải khách hàng -> 403
    const actor = requireAuth(req);
    if (actor.role !== 'customer') {
      throw new HttpError(403, 'Chỉ tài khoản khách hàng mới được đặt chuyến');
    }
    if (
      !isValidPoint(body.pickup) ||
      !isValidPoint(body.destination) ||
      !['cash', 'demo'].includes(body.method) ||
      (body.userId !== undefined && (typeof body.userId !== 'string' || !body.userId.trim()))
    ) {
      throw new HttpError(400, 'Thông tin chuyến đi không hợp lệ');
    }
    if (body.userId !== undefined && body.userId.trim() !== actor.id) {
      throw new HttpError(403, 'Bạn không có quyền đặt xe thay tài khoản khác');
    }
    if (isSamePoint(body.pickup, body.destination)) {
      throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
    }

    if (singleActiveRide && bookingCustomers.has(actor.id)) {
      throw new HttpError(409, 'Yêu cầu đặt xe của bạn đang được xử lý');
    }

    // Giữ khóa đến khi lưu chuyến để yêu cầu trùng không tạo thêm giao dịch.
    if (singleActiveRide) bookingCustomers.add(actor.id);
    const offer = { driverIds: [], moving: false };
    try {
      return await createRide(actor, res, body, requestId, offer);
    } finally {
      preparingOffers.delete(offer);
      bookingCustomers.delete(actor.id);
    }
  }

  async function createRide(actor, res, body, requestId, offer) {
    // Luôn lấy chủ chuyến từ token, không tin userId do trình duyệt gửi lên
    const userId = actor.id;

    const events = [];
    const routeStartedAt = Date.now();
    const quote = await calculateQuoteFromRoute(body.pickup, body.destination);
    if (quote.distanceKm > MAX_RIDE_DISTANCE_KM) {
      throw new HttpError(
        400,
        `Quãng đường vượt quá giới hạn ${MAX_RIDE_DISTANCE_KM} km. Vui lòng chọn tuyến ngắn hơn.`
      );
    }

    // OSRM có thể phục hồi sau khi khách đã xem giá ước tính. Chưa tạo giao dịch
    // nếu giá tính lại khác với số tiền khách vừa xác nhận trên giao diện.
    if (body.expectedFare !== undefined && body.expectedFare !== quote.fare) {
      sendJson(res, 409, {
        code: 'FARE_CHANGED',
        error: 'Giá chuyến đi đã thay đổi. Vui lòng tính lại giá trước khi xác nhận.'
      }, requestId);
      return true;
    }

    const user = await callInternalService(
      'user',
      '/users/' + encodeURIComponent(userId),
      'GET',
      undefined,
      undefined,
      requestId,
      events,
      'VERIFY_USER'
    );

    // Khách có thể đã đóng tab nên chưa có lần thăm dò nào xử lý chuyến hết hạn.
    if (singleActiveRide) {
      for (const previous of await store.filterByField('userId', userId)) {
        if (!ACTIVE_RIDE_STATUSES.has(previous.status)) continue;
        if (previous.status === 'SEARCHING' && offerExpired(previous)) {
          const reconciled = await reconcileRideIfNeeded(previous, requestId);
          if (reconciled?.status === 'CANCELLED') continue;
        }
        throw new HttpError(409, 'Bạn đang có chuyến chưa hoàn thành');
      }
    }

    const drivers = await callInternalService(
      'driver',
      '/drivers?onlineOnly=1',
      'GET',
      undefined,
      undefined,
      requestId,
      events,
      'FIND_ONLINE_DRIVERS'
    );
    if (!Array.isArray(drivers)) throw new HttpError(503, 'Chưa kiểm tra được danh sách tài xế');

    const candidateWithoutSelf = user.driverId ? drivers.filter(d => d.id !== user.driverId) : drivers;
    if (drivers.length && !candidateWithoutSelf.length) {
      throw new HttpError(400, 'Tài xế không thể tự nhận chuyến do chính mình đặt');
    }

    const { nearby, spawnIds } = matchDrivers(candidateWithoutSelf, await store.list(), body.pickup);

    // Chuyến chưa được lưu trong lúc Driver và Payment đang xử lý.
    preparingOffers.add(offer);
    let nearbyDrivers = nearby;
    if (!nearbyDrivers.length) {
      if (spawnIds.length) {
        offer.moving = true;
        offer.driverIds = spawnIds;
        const spawned = await callInternalService(
          'driver',
          '/drivers/demo-spawn',
          'POST',
          { pickup: body.pickup, driverIds: spawnIds },
          undefined,
          requestId,
          events,
          'DEMO_SPAWN_DRIVERS'
        );
        offer.moving = false;
        nearbyDrivers = Array.isArray(spawned) ? spawned.filter(d => isNearPickup(d, body.pickup)) : [];
      }
      if (!nearbyDrivers.length) {
        sendJson(res, 503, { code: 'NO_NEARBY_DRIVER', error: noDriversMessage }, requestId);
        return true;
      }
    }

    const sortedCandidates = [...nearbyDrivers].sort(
      (a, b) => calculateDistanceKm(a, body.pickup) - calculateDistanceKm(b, body.pickup)
    );
    const offeredDriver = sortedCandidates[0];
    offer.driverIds = sortedCandidates.map(d => d.id);

    events.push(
      createEventRecord({
        requestId,
        source: 'ride',
        target: quote.routeSource === 'osrm' ? 'osrm' : 'ride',
        method: 'GET',
        path: '/route/v1/driving',
        action: 'CALCULATE_ROUTE_FARE',
        status: 200,
        durationMs: Date.now() - routeStartedAt,
        detail: `${quote.distanceKm} km · ${quote.durationMin} phút · ${quote.fare}đ (${quote.routeSource})`
      })
    );

    // Payment cần rideId trước khi Ride ghi chuyến thành công.
    const rideId = await store.nextId();
    const nowMs = Date.now();
    const passengerName = (typeof user.name === 'string' && user.name.trim()) || actor.name || 'Khách hàng';
    const ride = {
      id: rideId,
      shortCode: 'CR-' + rideId.slice(4),
      userId,
      passengerName,
      passengerDriverId: user.driverId || null,
      pickup: body.pickup,
      destination: body.destination,
      pickupAddress: cleanAddress(body.pickupAddress),
      destinationAddress: cleanAddress(body.destinationAddress),
      driverId: null,
      offeredDriverId: offeredDriver.id,
      candidateDriverIds: offer.driverIds,
      rejectedDriverIds: [],
      offerExpiresAt: new Date(nowMs + OFFER_TIMEOUT_MS).toISOString(),
      distanceKm: quote.distanceKm,
      durationMin: quote.durationMin,
      routeGeometry: quote.geometry,
      routeSource: quote.routeSource,
      fare: quote.fare,
      status: 'SEARCHING',
      paymentSyncPending: false,
      createdAt: new Date(nowMs).toISOString(),
      events
    };

    ride.payment = await callInternalService(
      'payment',
      '/payments',
      'POST',
      { rideId: ride.id, amount: ride.fare, method: body.method },
      undefined,
      requestId,
      events,
      'CREATE_PAYMENT_' + (body.method === 'cash' ? 'PENDING' : 'AUTHORIZED')
    );

    events.push(
      createEventRecord({
        requestId,
        source: 'ride',
        target: 'driver',
        action: 'OFFER_DRIVER',
        status: 200,
        durationMs: 0,
        detail: `Gửi chuyến đi tới ${sortedCandidates.length} tài xế trực tuyến trong bán kính ${MAX_DRIVER_MATCH_RADIUS_KM} km (gần nhất: ${offeredDriver.name})`
      })
    );

    await store.insert(ride);
    sendJson(res, 200, {
      ...buildRideResponse(ride, null, offeredDriver),
      nearbyDriverCount: sortedCandidates.length
    }, requestId);
    return true;
  }

  async function handleRespondRide(req, res, rideId, body, requestId) {
    const actor = requireAuth(req, ['driver', 'admin']);
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!['accept', 'reject'].includes(action)) {
      throw new HttpError(400, 'Hành động phản hồi phải là accept hoặc reject');
    }
    if (inFlightRideUpdates.has(rideId)) {
      throw new HttpError(409, 'Chuyến đi đang được xử lý, vui lòng thử lại');
    }

    inFlightRideUpdates.add(rideId);
    try {
      const ride = await store.findById(rideId);
      if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');
      if (ride.status !== 'SEARCHING') {
        throw new HttpError(409, 'Chuyến đi này đã có tài xế khác nhận trước hoặc không còn mở');
      }

      if (offerExpired(ride)) {
        inFlightRideUpdates.delete(rideId);
        await reconcileRideIfNeeded(ride, requestId);
        throw new HttpError(409, 'Lời mời nhận chuyến đã hết thời gian chờ');
      }

      const targetDriverId =
        actor.role === 'admin'
          ? (typeof body.driverId === 'string' && body.driverId.trim()) || ride.offeredDriverId
          : actor.driverId;
      if (!targetDriverId) throw new HttpError(403, 'Không xác định được hồ sơ tài xế hợp lệ');
      if (ride.passengerDriverId && ride.passengerDriverId === targetDriverId) {
        throw new HttpError(403, 'Tài xế không thể tự nhận chuyến do chính mình đặt');
      }
      if ((ride.rejectedDriverIds || []).includes(targetDriverId)) {
        throw new HttpError(409, 'Bạn đã từ chối chuyến đi này');
      }

      if (action === 'reject') {
        await getDriverForOffer(ride, targetDriverId, requestId, undefined, 'reject');
        const nextRide = await offerNextDriverOrCancel(ride, targetDriverId, requestId);
        const nextDriver = nextRide.offeredDriverId
          ? await callInternalService('driver', '/drivers/' + encodeURIComponent(nextRide.offeredDriverId), 'GET', undefined, undefined, requestId)
              .catch(() => null)
          : null;
        sendJson(res, 200, buildRideResponse(nextRide, null, nextDriver), requestId);
        return true;
      }

      const assigned = await tryAssignDriver(ride, targetDriverId, requestId);
      if (!assigned) {
        throw new HttpError(409, 'Bạn đang nhận hoặc thực hiện một chuyến khác');
      }
      sendJson(res, 200, buildRideResponse(assigned.ride, assigned.driver), requestId);
      return true;
    } finally {
      inFlightRideUpdates.delete(rideId);
    }
  }

  async function handleAdminRides(req, res, requestId) {
    requireAuth(req, ['admin']);
    const list = await store.list();
    const reconciled = await Promise.all(list.map(r => reconcileRideIfNeeded(r, requestId)));
    // Chuyến hủy trước khi có tài xế chỉ có Admin đồng bộ lại được khoản hoàn tiền.
    const visible = reconciled.reverse().filter((ride, index) => index < 50 || ride.paymentSyncPending);
    const driverById = await resolveDriversMap(visible, requestId);

    const enriched = visible.map(ride => {
      const assignedDrv = ride.driverId ? driverById.get(ride.driverId) || null : null;
      const offeredDrv = !ride.driverId && ride.offeredDriverId ? driverById.get(ride.offeredDriverId) || null : null;
      return buildRideResponse(ride, assignedDrv, offeredDrv, 'admin');
    });
    sendJson(res, 200, enriched, requestId);
    return true;
  }

  async function handleListRides(req, res, requestUrl, viaGateway, requestId) {
    const driverId = (requestUrl.searchParams.get('driverId') || '').trim();
    const userId = (requestUrl.searchParams.get('userId') || '').trim();

    // Gọi qua Gateway (từ trình duyệt) bắt buộc đăng nhập; gọi nội bộ từ Driver Service được bảo vệ bằng INTERNAL_TOKEN
    const actor = viaGateway || req.headers.authorization ? requireAuth(req) : null;
    if (!driverId && !userId) {
      throw new HttpError(400, 'Vui lòng cung cấp userId để tra cứu danh sách chuyến đi');
    }
    if (actor) {
      if (driverId && actor.role !== 'admin' && !(actor.role === 'driver' && actor.driverId === driverId)) {
        throw new HttpError(403, 'Bạn không có quyền xem danh sách chuyến của tài xế khác');
      }
      if (!driverId && actor.role !== 'admin' && actor.id !== userId) {
        throw new HttpError(403, 'Bạn không có quyền xem lịch sử chuyến của người dùng khác');
      }
    }

    // Driver chỉ cần biết tài xế có bận hay không, tránh gọi ngược lại Driver để tải hồ sơ.
    if (!actor && driverId && requestUrl.searchParams.get('busyOnly') === '1') {
      const busy = assigningDrivers.has(driverId) ||
        (await store.filterByField('driverId', driverId)).some(r => DRIVER_BUSY_STATUSES.has(r.status));
      sendJson(res, 200, { busy }, requestId);
      return true;
    }

    let rawList;
    let canDriverSeeOpenRide = () => false;
    if (driverId) {
      const [all, requestingDriver] = await Promise.all([
        store.list(),
        callInternalService('driver', '/drivers/' + encodeURIComponent(driverId), 'GET', undefined, undefined, requestId)
          .catch(() => null)
      ]);
      const isDriverBusy = getBusyDriverIds(all).has(driverId);
      canDriverSeeOpenRide = r =>
        r.status === 'SEARCHING' &&
        requestingDriver?.approvalStatus === 'approved' &&
        requestingDriver?.isOnline === true &&
        !isDriverBusy &&
        !(r.rejectedDriverIds || []).includes(driverId) &&
        r.passengerDriverId !== driverId &&
        isNearPickup(requestingDriver, r.pickup);

      rawList = all.filter(r => r.driverId === driverId || canDriverSeeOpenRide(r));
    } else {
      rawList = await store.filterByField('userId', userId);
    }

    const reconciled = await Promise.all(rawList.map(r => reconcileRideIfNeeded(r, requestId)));
    const list = driverId ? reconciled.filter(r => r.driverId === driverId || canDriverSeeOpenRide(r)) : reconciled;
    const driverById = await resolveDriversMap(list, requestId);

    const enriched = [...list].reverse().map(ride => {
      const assignedDrv = ride.driverId ? driverById.get(ride.driverId) || null : null;
      const offeredDrv = !ride.driverId && ride.offeredDriverId ? driverById.get(ride.offeredDriverId) || null : null;
      return buildRideResponse(ride, assignedDrv, offeredDrv, actor?.role);
    });
    sendJson(res, 200, enriched, requestId);
    return true;
  }

  async function handleGetRideDetail(req, res, rideId, viaGateway, requestId) {
    // Gọi qua Gateway bắt buộc đăng nhập (401) trước khi tra cứu
    const actor = viaGateway || req.headers.authorization ? requireAuth(req) : null;
    let ride = await store.findById(rideId);
    if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');

    // Chỉ chủ chuyến, quản trị viên hoặc tài xế đã nhận chuyến mới được xem (chống IDOR)
    if (actor) {
      const isAllowed =
        actor.role === 'admin' ||
        actor.id === ride.userId ||
        (actor.role === 'driver' && actor.driverId && actor.driverId === ride.driverId);
      if (!isAllowed) {
        throw new HttpError(403, 'Bạn không có quyền xem chuyến đi này');
      }
    }

    ride = await reconcileRideIfNeeded(ride, requestId);
    if (ride.status === 'SEARCHING') {
      // Danh sách lúc tạo chuyến không phản ánh tài xế vừa rời trang hoặc đã từ chối.
      const online = await callInternalService('driver', '/drivers?onlineOnly=1', 'GET', undefined, undefined, requestId)
        .catch(() => null);
      const available = online?.filter(d => d.id !== ride.passengerDriverId && !ride.rejectedDriverIds?.includes(d.id));
      const nearby = available ? matchDrivers(available, await store.list(), ride.pickup).nearby : null;
      const offered = nearby?.find(d => d.id === ride.offeredDriverId);
      sendJson(res, 200, {
        ...buildRideResponse(ride, null, offered, actor?.role),
        nearbyDriverCount: nearby?.length ?? null
      }, requestId);
      return true;
    }
    const lookupDriverId = ride.driverId || ride.offeredDriverId;
    const rawDriver = lookupDriverId
      ? await callInternalService('driver', '/drivers/' + encodeURIComponent(lookupDriverId), 'GET', undefined, undefined, requestId)
          .catch(() => null)
      : null;

    sendJson(
      res,
      200,
      buildRideResponse(ride, ride.driverId ? rawDriver : null, !ride.driverId ? rawDriver : null, actor?.role),
      requestId
    );
    return true;
  }

  async function handleUpdateRideStatus(req, res, rideId, body, requestId) {
    const nextStatus = typeof body.status === 'string' ? body.status.trim() : '';
    if (!['ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(nextStatus)) {
      throw new HttpError(400, 'Trạng thái chuyến đi không hợp lệ');
    }
    if (inFlightRideUpdates.has(rideId)) {
      throw new HttpError(409, 'Chuyến đi đang được xử lý, vui lòng chờ giây lát');
    }

    // Bắt buộc đăng nhập: không có token -> 401
    const actor = requireAuth(req, ['customer', 'driver', 'admin']);

    inFlightRideUpdates.add(rideId);
    try {
      const ride = await store.findById(rideId);
      if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');

      const allowedTransitions = RIDE_TRANSITIONS[ride.status] || [];
      if (!allowedTransitions.includes(nextStatus)) {
        throw new HttpError(409, `Không thể chuyển trạng thái chuyến từ ${ride.status} sang ${nextStatus}`);
      }

      const isAssignedDriver = actor.role === 'driver' && actor.driverId && actor.driverId === ride.driverId;
      const isCustomerOwner = actor.id === ride.userId;

      if (nextStatus === 'CANCELLED') {
        if (ride.status === 'IN_PROGRESS') {
          if (actor.role !== 'admin' && !isAssignedDriver) {
            throw new HttpError(403, 'Chuyến đang di chuyển, chỉ tài xế hoặc quản trị viên mới được hủy sự cố');
          }
        } else if (actor.role !== 'admin' && !isCustomerOwner && !isAssignedDriver) {
          throw new HttpError(403, 'Bạn không có quyền hủy chuyến này');
        }
      } else if (actor.role !== 'admin' && !isAssignedDriver) {
        throw new HttpError(403, 'Chỉ tài xế được gán hoặc quản trị viên mới được cập nhật bước chuyến');
      }

      if (isAssignedDriver) {
        const driverProfile = await callInternalService(
          'driver',
          '/drivers/' + encodeURIComponent(actor.driverId),
          'GET',
          undefined,
          undefined,
          requestId
        );
        if (driverProfile.approvalStatus !== 'approved') {
          throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
        }
      }

      const events = [...(ride.events || [])];
      const defaultReason =
        actor.role === 'customer'
          ? 'Khách hàng hủy chuyến'
          : actor.role === 'driver'
            ? 'Tài xế hủy do sự cố'
            : 'Quản trị viên hủy chuyến';
      const cancelReason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 160)
          : nextStatus === 'CANCELLED'
            ? defaultReason
            : '';

      events.push(
        createEventRecord({
          requestId,
          source: actor.role === 'driver' ? 'driver' : actor.role === 'admin' ? 'admin' : 'user',
          target: 'ride',
          method: 'PATCH',
          path: `/rides/${ride.id}/status`,
          action: `RIDE_${nextStatus}`,
          status: 200,
          durationMs: 0,
          detail: `${ride.status} -> ${nextStatus}${cancelReason ? ` (${cancelReason})` : ''}`
        })
      );

      // Đồng bộ Payment Service (Eventual Consistency: lỗi lúc COMPLETED vẫn lưu COMPLETED + bật paymentSyncPending)
      const syncResult = await syncPaymentForRideStatus(ride, nextStatus, events, requestId);

      const nowIso = new Date().toISOString();
      const updatedRide = await store.update(ride.id, current => {
        const next = {
          ...current,
          status: nextStatus,
          payment: syncResult.payment,
          paymentSyncPending: syncResult.paymentSyncPending,
          paymentSyncError: syncResult.paymentSyncError,
          events
        };
        if (nextStatus === 'ARRIVED') next.arrivedAt = nowIso;
        if (nextStatus === 'IN_PROGRESS') next.startedAt = nowIso;
        if (nextStatus === 'COMPLETED') next.completedAt = nowIso;
        if (nextStatus === 'CANCELLED') {
          next.cancelledAt = nowIso;
          next.cancelledBy = actor.role;
          next.cancelReason = cancelReason;
          next.offeredDriverId = null;
        }
        return next;
      });

      const driver = updatedRide.driverId
        ? await callInternalService('driver', '/drivers/' + encodeURIComponent(updatedRide.driverId), 'GET', undefined, undefined, requestId)
            .catch(() => null)
        : null;

      sendJson(res, 200, buildRideResponse(updatedRide, driver, null, actor.role), requestId);
      return true;
    } finally {
      inFlightRideUpdates.delete(rideId);
    }
  }

  async function handleRetryPayment(req, res, rideId, requestId) {
    const actor = requireAuth(req, ['driver', 'admin']);
    if (inFlightRideUpdates.has(rideId)) {
      throw new HttpError(409, 'Chuyến đi đang được xử lý, vui lòng thử lại');
    }
    inFlightRideUpdates.add(rideId);
    try {
      const ride = await retryPayment(actor, rideId, requestId);
      const result = actor.role === 'admin' ? ride : { ...ride, events: undefined };
      sendJson(res, 200, result, requestId);
      return true;
    } finally {
      inFlightRideUpdates.delete(rideId);
    }
  }

  async function retryPayment(actor, rideId, requestId) {
    const ride = await store.findById(rideId);
    if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');
    if (actor.role !== 'admin' && actor.driverId !== ride.driverId) {
      throw new HttpError(403, 'Bạn không có quyền đồng bộ thanh toán cho chuyến này');
    }
    if (!['COMPLETED', 'CANCELLED'].includes(ride.status)) {
      throw new HttpError(409, 'Chỉ đồng bộ lại thanh toán cho chuyến đã kết thúc');
    }
    if (!ride.paymentSyncPending) return ride;

    const events = [...(ride.events || [])];
    const syncResult = await syncPaymentForRideStatus(ride, ride.status, events, requestId);
    const updated = await store.update(ride.id, current => ({
      ...current,
      payment: syncResult.payment,
      paymentSyncPending: syncResult.paymentSyncPending,
      paymentSyncError: syncResult.paymentSyncError,
      events
    }));

    if (syncResult.paymentSyncPending) {
      throw new HttpError(503, syncResult.paymentSyncError || 'Payment Service vẫn đang gián đoạn');
    }

    return updated;
  }

  return async function handleRideRoutes(req, res, requestUrl, parts, body, requestId) {
    const viaGateway = req.headers['x-via-gateway'] === '1';

    if (req.method === 'POST' && requestUrl.pathname === '/quote') {
      return await handleQuote(res, body, requestId);
    }
    if (req.method === 'POST' && requestUrl.pathname === '/rides') {
      return await handleCreateRide(req, res, body, requestId);
    }
    if (req.method === 'POST' && parts[0] === 'rides' && parts[1] && parts[2] === 'respond') {
      return await handleRespondRide(req, res, parts[1], body, requestId);
    }
    if (req.method === 'GET' && requestUrl.pathname === '/admin/rides') {
      return await handleAdminRides(req, res, requestId);
    }
    if (req.method === 'GET' && requestUrl.pathname === '/rides') {
      return await handleListRides(req, res, requestUrl, viaGateway, requestId);
    }
    if (req.method === 'GET' && parts[0] === 'rides' && parts[1] && !parts[2]) {
      return await handleGetRideDetail(req, res, parts[1], viaGateway, requestId);
    }
    if (req.method === 'PATCH' && parts[0] === 'rides' && parts[1] && parts[2] === 'status') {
      return await handleUpdateRideStatus(req, res, parts[1], body, requestId);
    }
    if (req.method === 'POST' && parts[0] === 'rides' && parts[1] && parts[2] === 'retry-payment') {
      return await handleRetryPayment(req, res, parts[1], requestId);
    }

    return false;
  };
}

module.exports = { createRideRoutes };
