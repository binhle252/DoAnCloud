/*
 * SERVICE 4: RIDE SERVICE (cổng 3004)
 * Báo giá OSRM, điều phối broadcast (ai nhận trước được trước), giới hạn bán kính,
 * lazy timeout, Eventual Consistency và ghi Event Log phân tán thật.
 */

function createRideRoutes(ctx) {
  const {
    crypto,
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

  function getBusyDriverIds(rides, excludeRideId = null) {
    return new Set(
      rides
        .filter(r => (!excludeRideId || r.id !== excludeRideId) && DRIVER_BUSY_STATUSES.has(r.status) && r.driverId)
        .map(r => r.driverId)
    );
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

  // Kiểm tra lazy timeout (mặc định 45 giây) và chế độ DEMO_AUTO_ACCEPT=1
  async function reconcileRideIfNeeded(ride, reqId) {
    if (!ride || ride.status !== 'SEARCHING') return ride;

    const now = Date.now();
    const createdMs = Date.parse(ride.createdAt || '');
    const expiresMs = Date.parse(ride.offerExpiresAt || '');

    const shouldAutoAccept =
      DEMO_AUTO_ACCEPT &&
      ride.offeredDriverId &&
      Number.isFinite(createdMs) &&
      now - createdMs >= DEMO_AUTO_ACCEPT_DELAY_MS;
    const isExpired = Number.isFinite(expiresMs) && now > expiresMs;

    if (!shouldAutoAccept && !isExpired) return ride;
    if (inFlightRideUpdates.has(ride.id)) return ride;

    inFlightRideUpdates.add(ride.id);
    try {
      const fresh = await store.findById(ride.id);
      if (!fresh || fresh.status !== 'SEARCHING') return fresh;

      if (shouldAutoAccept && fresh.offeredDriverId) {
        const events = [...(fresh.events || [])];
        const driver = await callInternalService(
          'driver',
          '/drivers/' + encodeURIComponent(fresh.offeredDriverId),
          'GET',
          undefined,
          undefined,
          reqId,
          events,
          'CHECK_DRIVER_AUTO_ACCEPT'
        ).catch(() => null);

        if (driver && driver.approvalStatus === 'approved' && driver.isOnline) {
          const approachRoute = await routeService.getRoute(driver, fresh.pickup);
          events.push(
            createEventRecord({
              requestId: reqId,
              source: 'ride',
              target: 'ride',
              action: 'AUTO_ACCEPTED_DEMO',
              status: 200,
              durationMs: 0,
              detail: `Tự động gán tài xế ${driver.name} (DEMO_AUTO_ACCEPT=1)`
            })
          );
          return await store.update(fresh.id, current => ({
            ...current,
            status: 'ASSIGNED',
            driverId: driver.id,
            offeredDriverId: null,
            assignedAt: new Date().toISOString(),
            approachRoute,
            events
          }));
        }
      }

      const freshExpiresMs = Date.parse(fresh.offerExpiresAt || '');
      if (!Number.isFinite(freshExpiresMs) || Date.now() <= freshExpiresMs) {
        return fresh;
      }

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
  async function offerNextDriverOrCancel(ride, rejectedDriverId, reqId, actionTag) {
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
    ).catch(() => []);

    const busyIds = getBusyDriverIds(await store.list(), ride.id);
    const excludeDriverId = ride.passengerDriverId || null;
    const candidates = onlineDrivers
      .filter(
        d =>
          !rejected.includes(d.id) &&
          !busyIds.has(d.id) &&
          (!excludeDriverId || d.id !== excludeDriverId) &&
          ((Array.isArray(ride.candidateDriverIds) && ride.candidateDriverIds.includes(d.id)) ||
            calculateDistanceKm(d, ride.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM)
      )
      .sort((a, b) => calculateDistanceKm(a, ride.pickup) - calculateDistanceKm(b, ride.pickup));

    if (candidates.length > 0) {
      const nextDriver = candidates[0];
      events.push(
        createEventRecord({
          requestId: reqId,
          source: 'driver',
          target: 'ride',
          action: actionTag,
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

  async function handleQuote(res, body, requestId) {
    if (!isValidPoint(body.pickup) || !isValidPoint(body.destination)) {
      throw new HttpError(400, 'Tọa độ không hợp lệ');
    }
    if (isSamePoint(body.pickup, body.destination)) {
      throw new HttpError(400, 'Điểm đón và điểm đến không được trùng nhau');
    }

    const quote = await calculateQuoteFromRoute(body.pickup, body.destination);
    if (quote.distanceKm > MAX_RIDE_DISTANCE_KM) {
      sendJson(
        res,
        200,
        {
          ...quote,
          serviceable: false,
          unserviceableReason: `Quãng đường vượt quá giới hạn ${MAX_RIDE_DISTANCE_KM} km. Vui lòng chọn tuyến ngắn hơn.`,
          nearbyDriverCount: 0,
          maxDistanceKm: MAX_RIDE_DISTANCE_KM,
          matchRadiusKm: MAX_DRIVER_MATCH_RADIUS_KM,
          demoSpawnEnabled: DEMO_SPAWN,
          demoSpawnWillTrigger: false
        },
        requestId
      );
      return true;
    }

    const onlineDrivers = await callInternalService(
      'driver',
      '/drivers?onlineOnly=1',
      'GET',
      undefined,
      undefined,
      requestId
    ).catch(() => null);

    let serviceable = true;
    let unserviceableReason = null;
    let nearbyDriverCount = Array.isArray(onlineDrivers) ? onlineDrivers.length : 0;
    let demoSpawnWillTrigger = false;

    // Fail-closed: nếu không kiểm tra được tài xế trực tuyến (Driver Service lỗi),
    // báo giá trả serviceable=null + lý do, thay vì giả định "có tài xế" như trước.
    if (!Array.isArray(onlineDrivers)) {
      sendJson(
        res,
        200,
        {
          ...quote,
          serviceable: null,
          unserviceableReason: 'Không kiểm tra được tài xế trực tuyến lúc này. Bạn vẫn có thể thử đặt xe.',
          nearbyDriverCount: 0,
          maxDistanceKm: MAX_RIDE_DISTANCE_KM,
          matchRadiusKm: MAX_DRIVER_MATCH_RADIUS_KM,
          demoSpawnEnabled: DEMO_SPAWN,
          demoSpawnWillTrigger: false
        },
        requestId
      );
      return true;
    }

    {
      const busyIds = getBusyDriverIds(await store.list());
      const idleDrivers = onlineDrivers.filter(d => !busyIds.has(d.id));
      const nearbyDrivers = idleDrivers.filter(
        d => calculateDistanceKm(d, body.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM
      );
      nearbyDriverCount = nearbyDrivers.length;

      if (nearbyDrivers.length === 0) {
        if (DEMO_SPAWN && idleDrivers.length > 0) {
          serviceable = true;
          demoSpawnWillTrigger = true;
        } else {
          serviceable = false;
          unserviceableReason =
            idleDrivers.length === 0
              ? 'Hiện chưa có tài xế trực tuyến sẵn sàng.'
              : `Chưa có tài xế quanh khu vực này (bán kính ${MAX_DRIVER_MATCH_RADIUS_KM} km).`;
        }
      }
    }

    sendJson(
      res,
      200,
      {
        ...quote,
        serviceable,
        unserviceableReason,
        nearbyDriverCount,
        maxDistanceKm: MAX_RIDE_DISTANCE_KM,
        matchRadiusKm: MAX_DRIVER_MATCH_RADIUS_KM,
        demoSpawnEnabled: DEMO_SPAWN,
        demoSpawnWillTrigger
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

    const existingRides = await store.list();
    // Mặc định mỗi khách hàng chỉ được 1 chuyến đang mở (tắt bằng SINGLE_ACTIVE_RIDE=0)
    if (
      process.env.SINGLE_ACTIVE_RIDE !== '0' &&
      existingRides.some(r => r.userId === userId && ACTIVE_RIDE_STATUSES.has(r.status))
    ) {
      throw new HttpError(409, 'Bạn đang có chuyến chưa hoàn thành');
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
    if (!Array.isArray(drivers) || !drivers.length) {
      throw new HttpError(503, 'Hiện không có tài xế trực tuyến sẵn sàng');
    }

    const candidateWithoutSelf = user.driverId ? drivers.filter(d => d.id !== user.driverId) : drivers;
    if (!candidateWithoutSelf.length) {
      throw new HttpError(400, 'Tài xế không thể tự nhận chuyến do chính mình đặt');
    }

    const busyIds = getBusyDriverIds(existingRides);
    const idleDrivers = candidateWithoutSelf.filter(d => !busyIds.has(d.id));
    if (!idleDrivers.length) {
      throw new HttpError(503, 'Tất cả tài xế trực tuyến hiện đều đang bận');
    }

    let nearbyDrivers = idleDrivers.filter(d => calculateDistanceKm(d, body.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM);
    if (!nearbyDrivers.length) {
      if (DEMO_SPAWN) {
        const spawned = await callInternalService(
          'driver',
          '/drivers/demo-spawn',
          'POST',
          { pickup: body.pickup, driverIds: idleDrivers.slice(0, 2).map(d => d.id) },
          undefined,
          requestId,
          events,
          'DEMO_SPAWN_DRIVERS'
        );
        nearbyDrivers = Array.isArray(spawned) ? spawned : [];
      }
      if (!nearbyDrivers.length) {
        throw new HttpError(503, `Chưa có tài xế quanh khu vực này (bán kính ${MAX_DRIVER_MATCH_RADIUS_KM} km)`);
      }
    }

    const sortedCandidates = [...nearbyDrivers].sort(
      (a, b) => calculateDistanceKm(a, body.pickup) - calculateDistanceKm(b, body.pickup)
    );
    const offeredDriver = sortedCandidates[0];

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

    const rideId = crypto.randomUUID();
    const nowMs = Date.now();
    const passengerName = (typeof user.name === 'string' && user.name.trim()) || actor.name || 'Khách hàng';
    const ride = {
      id: rideId,
      shortCode: 'CR-' + rideId.slice(0, 6).toUpperCase(),
      userId,
      passengerName,
      passengerDriverId: user.driverId || null,
      pickup: body.pickup,
      destination: body.destination,
      driverId: null,
      offeredDriverId: offeredDriver.id,
      candidateDriverIds: sortedCandidates.map(d => d.id),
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
    sendJson(res, 200, buildRideResponse(ride, null, offeredDriver), requestId);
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

      const expiresMs = Date.parse(ride.offerExpiresAt || '');
      if (Number.isFinite(expiresMs) && Date.now() > expiresMs) {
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

      const events = [...(ride.events || [])];
      const driverProfile = await callInternalService(
        'driver',
        '/drivers/' + encodeURIComponent(targetDriverId),
        'GET',
        undefined,
        undefined,
        requestId,
        events,
        'VERIFY_DRIVER_RESPOND'
      );
      if (driverProfile.approvalStatus !== 'approved') {
        throw new HttpError(403, 'Tài khoản tài xế chưa được duyệt hoặc đang bị khóa');
      }
      if (!driverProfile.isOnline) {
        throw new HttpError(409, 'Tài xế đang ngoại tuyến (Offline), không thể nhận chuyến');
      }

      // Chống phá điều phối: một tài xế KHÔNG thuộc danh sách ứng viên (không được mời,
      // không nằm trong bán kính) không được "từ chối hộ" chuyến của người khác.
      const isCandidateOrNear =
        (Array.isArray(ride.candidateDriverIds) && ride.candidateDriverIds.includes(targetDriverId)) ||
        calculateDistanceKm(driverProfile, ride.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM;
      if (action === 'reject' && !isCandidateOrNear) {
        throw new HttpError(403, 'Bạn không thuộc phạm vi nhận chuyến này nên không thể từ chối');
      }

      if (action === 'reject') {
        const nextRide = await offerNextDriverOrCancel(ride, targetDriverId, requestId, 'DRIVER_REJECTED');
        const nextDriver = nextRide.offeredDriverId
          ? await callInternalService('driver', '/drivers/' + encodeURIComponent(nextRide.offeredDriverId), 'GET', undefined, undefined, requestId)
              .catch(() => null)
          : null;
        sendJson(res, 200, buildRideResponse(nextRide, null, nextDriver), requestId);
        return true;
      }

      // Kiểm tra delay 5 giây sau khi đổi vị trí, kiểm tra bán kính và chống nhận 2 chuyến
      const cooldownUntilMs = Date.parse(driverProfile.locationCooldownUntil || '');
      if (Number.isFinite(cooldownUntilMs) && Date.now() < cooldownUntilMs) {
        const waitSec = Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
        throw new HttpError(
          429,
          `Vừa đổi vị trí. Vui lòng chờ ${waitSec} giây để đồng bộ tọa độ trước khi nhận chuyến`
        );
      }

      const isCandidate = Array.isArray(ride.candidateDriverIds) && ride.candidateDriverIds.includes(targetDriverId);
      const withinRadius = calculateDistanceKm(driverProfile, ride.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM;
      if (!isCandidate && !withinRadius) {
        throw new HttpError(403, 'Điểm đón nằm ngoài phạm vi nhận chuyến của bạn');
      }

      const driverRides = await store.filterByField('driverId', targetDriverId);
      if (driverRides.some(other => other.id !== ride.id && DRIVER_BUSY_STATUSES.has(other.status))) {
        throw new HttpError(409, 'Bạn đang thực hiện một chuyến khác, vui lòng hoàn thành trước');
      }

      const approachStarted = Date.now();
      const approachRoute = await routeService.getRoute(driverProfile, ride.pickup);
      events.push(
        createEventRecord({
          requestId,
          source: 'driver',
          target: 'ride',
          action: 'DRIVER_ACCEPTED',
          status: 200,
          durationMs: Date.now() - approachStarted,
          detail: `${driverProfile.name} chấp nhận chuyến đi (cách ${approachRoute.distanceKm} km, ~${approachRoute.durationMin} phút)`
        })
      );

      const updated = await store.update(ride.id, current => ({
        ...current,
        status: 'ASSIGNED',
        driverId: driverProfile.id,
        offeredDriverId: null,
        assignedAt: new Date().toISOString(),
        approachRoute,
        events
      }));
      sendJson(res, 200, buildRideResponse(updated, driverProfile), requestId);
      return true;
    } finally {
      inFlightRideUpdates.delete(rideId);
    }
  }

  async function handleAdminRides(req, res, requestId) {
    requireAuth(req, ['admin']);
    const list = await store.list();
    const reconciled = await Promise.all(list.map(r => reconcileRideIfNeeded(r, requestId)));
    const driverById = await resolveDriversMap(reconciled, requestId);

    const enriched = [...reconciled].reverse().slice(0, 50).map(ride => {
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
        ((Array.isArray(r.candidateDriverIds) && r.candidateDriverIds.includes(driverId)) ||
          calculateDistanceKm(requestingDriver, r.pickup) <= MAX_DRIVER_MATCH_RADIUS_KM);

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
    const ride = await store.findById(rideId);
    if (!ride) throw new HttpError(404, 'Không tìm thấy chuyến đi');
    if (actor.role !== 'admin' && actor.driverId !== ride.driverId) {
      throw new HttpError(403, 'Bạn không có quyền đồng bộ thanh toán cho chuyến này');
    }
    if (!['COMPLETED', 'CANCELLED'].includes(ride.status)) {
      throw new HttpError(409, 'Chỉ đồng bộ lại thanh toán cho chuyến đã kết thúc');
    }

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

    sendJson(res, 200, updated, requestId);
    return true;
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
