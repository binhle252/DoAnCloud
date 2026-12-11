/*
 * SERVICE 3: PAYMENT SERVICE (cổng 3003)
 * Quản lý máy trạng thái thanh toán: PENDING / AUTHORIZED -> CAPTURED / REFUNDED / CANCELLED.
 */

function createPaymentRoutes(ctx) {
  const {
    crypto,
    store,
    HttpError,
    sendJson,
    inFlightPaymentUpdates,
    constants: { PAYMENT_TRANSITIONS }
  } = ctx;

  async function handleCreatePayment(res, body, requestId) {
    if (
      typeof body.rideId !== 'string' ||
      !body.rideId.trim() ||
      !Number.isInteger(body.amount) ||
      body.amount < 0 ||
      !['cash', 'demo'].includes(body.method)
    ) {
      throw new HttpError(400, 'Thanh toán không hợp lệ');
    }

    let payment = await store.findByField('rideId', body.rideId);
    if (!payment) {
      const nowIso = new Date().toISOString();
      const initialStatus = body.method === 'cash' ? 'PENDING' : 'AUTHORIZED';
      const record = {
        id: crypto.randomUUID(),
        rideId: body.rideId,
        amount: body.amount,
        method: body.method,
        status: initialStatus,
        createdAt: nowIso
      };
      if (initialStatus === 'AUTHORIZED') record.authorizedAt = nowIso;
      try {
        payment = await store.insert(record);
      } catch (err) {
        // Chế độ Postgres: 2 request tạo thanh toán cùng lúc -> chỉ mục UNIQUE chặn bản ghi đôi.
        // Chấp nhận bản ghi đã thắng (idempotent) thay vì trả 409 cho người đặt xe.
        if (err && err.code === '23505') {
          payment = await store.findByField('rideId', body.rideId);
        } else {
          throw err;
        }
      }
    }

    sendJson(res, 200, payment, requestId);
    return true;
  }

  async function handleUpdatePaymentStatus(res, paymentId, body, requestId) {
    const nextStatus = typeof body.status === 'string' ? body.status.trim() : '';
    if (!['CAPTURED', 'REFUNDED', 'CANCELLED'].includes(nextStatus)) {
      throw new HttpError(400, 'Trạng thái thanh toán không hợp lệ');
    }

    // Khóa trong tiến trình: 2 PATCH đồng thời cho cùng 1 payment bị tuần tự hóa,
    // PATCH thứ hai đọc lại trạng thái mới và trả 409 đúng quy tắc state machine.
    if (inFlightPaymentUpdates.has(paymentId)) {
      throw new HttpError(409, 'Thanh toán đang được xử lý, vui lòng thử lại');
    }
    inFlightPaymentUpdates.add(paymentId);
    try {
      const currentPayment = await store.findById(paymentId);
      if (!currentPayment) throw new HttpError(404, 'Không tìm thấy giao dịch thanh toán');

      // Idempotent: gọi lặp cùng trạng thái đích vẫn trả về 200 OK
      if (currentPayment.status === nextStatus) {
        sendJson(res, 200, currentPayment, requestId);
        return true;
      }

      const allowedNext = PAYMENT_TRANSITIONS[currentPayment.status] || [];
      if (!allowedNext.includes(nextStatus)) {
        throw new HttpError(
          409,
          `Không thể chuyển thanh toán từ ${currentPayment.status} sang ${nextStatus}`
        );
      }

      const updated = await store.update(paymentId, current => {
        const next = { ...current, status: nextStatus };
        const nowIso = new Date().toISOString();
        if (nextStatus === 'CAPTURED') next.capturedAt = nowIso;
        if (nextStatus === 'REFUNDED') next.refundedAt = nowIso;
        if (nextStatus === 'CANCELLED') next.cancelledAt = nowIso;
        return next;
      });

      sendJson(res, 200, updated, requestId);
      return true;
    } finally {
      inFlightPaymentUpdates.delete(paymentId);
    }
  }

  return async function handlePaymentRoutes(req, res, requestUrl, parts, body, requestId) {
    if (req.method === 'POST' && requestUrl.pathname === '/payments') {
      return await handleCreatePayment(res, body, requestId);
    }
    if (req.method === 'PATCH' && parts[0] === 'payments' && parts[1]) {
      return await handleUpdatePaymentStatus(res, parts[1], body, requestId);
    }
    return false;
  };
}

module.exports = { createPaymentRoutes };
