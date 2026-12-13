/*
 * FILE NÀY LÀM GÌ?
 *   Quản lý các tính năng mở rộng và phân quyền giao diện CloudRide:
 *     1. Đăng nhập / Đăng ký và phân quyền hiển thị Tab theo đúng vai trò (Khách, Tài xế, Admin).
 *     2. Tab Lịch sử và Giao dịch (tự đồng bộ 3 giây, hiển thị đúng giờ Việt Nam và Payment State Machine).
 *     3. Tab Tài xế: Online/Offline, Bản đồ chọn/kéo vị trí (không nhập tay lat/lng),
 *        nhận/từ chối chuyến đi có đếm ngược và cập nhật từng bước (ASSIGNED -> ARRIVED -> IN_PROGRESS -> COMPLETED).
 *     4. Tab Quản trị và Hệ thống: Health 4 Microservices (10s, kèm độ trễ ms), Distributed Event Log thật
 *        của từng chuyến đi (Gateway -> Ride -> User -> Driver -> Payment) và Duyệt/Khóa tài xế.
 */

(() => {
  // ==================== 1. HẰNG SỐ VÀ NHÃN STATE MACHINE ====================

  const TOKEN_KEY = 'cloudride_auth_token_v1';
  const formatVnd = amount => new Intl.NumberFormat('vi-VN').format(amount || 0) + ' ₫';
  const formatKm = km => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(Number(km) || 0) + ' km';
  const formatCountdownSec = sec => (sec >= 60 ? `${Math.floor(sec / 60)}p ${sec % 60}s` : `${sec}s`);
  const formatVnDateTime = iso =>
    new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const formatVnTime = iso =>
    new Date(iso).toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

  const ROLE_LABELS = {
    customer: 'Khách hàng',
    driver: 'Tài xế',
    admin: 'Quản trị'
  };

  const RIDE_STATUS_LABELS = {
    SEARCHING: 'Đang tìm tài xế',
    ASSIGNED: 'Đã nhận chuyến',
    ARRIVED: 'Đã đến điểm đón',
    IN_PROGRESS: 'Đang thực hiện',
    COMPLETED: 'Hoàn thành',
    CANCELLED: 'Đã hủy'
  };

  const PAYMENT_LABELS = {
    PENDING: 'Chưa thanh toán',
    AUTHORIZED: 'Đang giữ tiền tạm',
    CAPTURED: 'Đã thanh toán',
    REFUNDED: 'Đã hoàn / hủy giữ tiền',
    CANCELLED: 'Đã hủy thanh toán'
  };

  const APPROVAL_LABELS = {
    approved: 'Đã duyệt',
    pending: 'Chờ duyệt',
    rejected: 'Bị từ chối',
    locked: 'Đã bị khóa'
  };

  const LOCATION_PRESETS = [
    { name: 'Quận 1 (Đức Bà)', lat: 10.7798, lng: 106.699 },
    { name: 'Quận 3 (Võ Thị Sáu)', lat: 10.786, lng: 106.683 },
    { name: 'Bình Thạnh (Hàng Xanh)', lat: 10.8012, lng: 106.7115 },
    { name: 'Quận 7 (Phú Mỹ Hưng)', lat: 10.7295, lng: 106.7217 }
  ];

  // ==================== 2. TRẠNG THÁI PHIÊN VÀ HÀM TIỆN ÍCH ====================

  let token = '';
  let currentUser = null;
  let currentDriver = null;
  let driverOnTrip = false;
  let activeTab = 'book';
  let authMode = 'login';
  let sessionVersion = 0;
  let nextRenderId = 0;
  const lastRender = new Map();

  // Phản hồi chậm không được thay dữ liệu của phiên mới hoặc lần cập nhật mới hơn.
  function beginRender(tab) {
    const session = sessionVersion;
    const id = ++nextRenderId;
    return () => {
      if (session !== sessionVersion || id < lastRender.get(tab)) return false;
      lastRender.set(tab, id);
      return true;
    };
  }

  // Giữ instance bản đồ và trạng thái UI phụ tránh bị nháy khi polling
  let driverMap = null;
  let driverMapMarker = null;
  let driverRideRouteLayer = null;
  let driverPickupMarker = null;
  let lastDriverPin = null;
  let lastDriverAddress = '';
  let driverCooldownTimer = null;
  let currentDriverCooldownUntilMs = 0;
  let lastDriverCoordKey = '';
  let lastHealthSnapshot = null;
  let lastHealthFetchedAt = 0;
  let expandedRideIds = new Set();

  const getById = id => document.getElementById(id);

  function createElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function callPortalApi(path, { method = 'GET', body, keepalive = false } = {}) {
    const session = sessionVersion;
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;

    const res = await fetch('/api/' + path, {
      method,
      headers,
      keepalive,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && token && session === sessionVersion && path !== 'auth/login') expireSession();
      throw Object.assign(new Error(data.error || `Lỗi HTTP ${res.status}`), { status: res.status });
    }
    return data;
  }

  // Mỗi trang dùng mã riêng, kể cả khi nhân đôi tab. Đóng một tab không
  // đổi lựa chọn nhận chuyến hoặc ngắt kết nối của các tab còn lại.
  let driverTab = null;

  function sendPresence(tab, active) {
    return callPortalApi(`drivers/${encodeURIComponent(tab.driverId)}/presence`, {
      method: 'POST', body: { tabId: tab.id, active }, keepalive: !active
    }).catch(() => null); // Nếu mạng mất, máy chủ sẽ tự hết hạn kết nối.
  }

  function closeDriverTab() {
    if (!driverTab) return;
    const tab = driverTab;
    driverTab = null;
    clearInterval(tab.timer);
    sendPresence(tab, false);
  }

  function openDriverTab() {
    if (driverTab || currentUser?.role !== 'driver' || !currentUser.driverId) return;
    const tab = {
      id: window.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2),
      driverId: currentUser.driverId
    };
    driverTab = tab;
    tab.timer = setInterval(() => sendPresence(tab, true), 15000);
    sendPresence(tab, true).then(() => {
      if (driverTab === tab) renderActiveTab();
    });
  }

  function saveToken(nextToken) {
    closeDriverTab();
    token = nextToken || '';
    window.__cloudrideAuthToken = token;
    try {
      // Khách, tài xế và quản trị có thể mở ba tab trong cùng trình duyệt.
      if (token) sessionStorage.setItem(TOKEN_KEY, token);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      // Vẫn dùng được phiên trong bộ nhớ nếu trình duyệt chặn lưu trữ.
    }
  }

  function expireSession() {
    saveToken('');
    applySession(null, null);
    const fb = getById('authFeedback');
    fb.textContent = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
    fb.hidden = false;
  }

  // ==================== 3. PHÂN QUYỀN HIỂN THỊ TAB THEO VAI TRÒ ====================

  function getAllowedTabsForRole(role) {
    if (role === 'admin') return ['admin'];
    if (role === 'driver') return ['driver', 'history'];
    if (role === 'customer') return ['book', 'history'];
    return ['book'];
  }

  function updateIntroForRoleAndTab(role, tab) {
    const eyebrowEl = getById('introEyebrow');
    const titleEl = getById('introTitle');
    const subtitleEl = getById('introSubtitle');
    if (!eyebrowEl || !titleEl || !subtitleEl) return;

    if (role === 'admin') {
      eyebrowEl.textContent = 'QUẢN TRỊ HỆ THỐNG CLOUD';
      titleEl.textContent = 'Bảng điều khiển';
      subtitleEl.textContent = 'Giám sát sức khỏe 4 microservice, luồng sự kiện phân tán và duyệt hồ sơ tài xế.';
    } else if (role === 'driver' && tab === 'driver') {
      eyebrowEl.textContent = 'ĐỐI TÁC TÀI XẾ';
      titleEl.textContent = 'Sẵn sàng nhận chuyến?';
      subtitleEl.textContent = 'Bật trực tuyến, định vị trên bản đồ và nhận chuyến đi gần bạn.';
    } else if (role === 'driver' && tab === 'history') {
      eyebrowEl.textContent = 'ĐỐI TÁC TÀI XẾ';
      titleEl.textContent = 'Lịch sử chuyến đi';
      subtitleEl.textContent = 'Theo dõi các chuyến đã hoàn thành và doanh thu giao dịch của bạn.';
    } else if (role === 'customer' && tab === 'history') {
      eyebrowEl.textContent = 'CHUYẾN ĐI CỦA BẠN';
      titleEl.textContent = 'Lịch sử và Giao dịch';
      subtitleEl.textContent = 'Xem lại các chuyến đã đặt và trạng thái thanh toán của bạn.';
    } else {
      eyebrowEl.textContent = 'DI CHUYỂN THÔNG MINH';
      titleEl.textContent = 'Đi đâu hôm nay?';
      subtitleEl.textContent = 'Chọn điểm đón, điểm đến trên bản đồ và theo dõi tài xế theo thời gian thực.';
    }
  }

  function syncRoleTabVisibility({ preferredTab = null } = {}) {
    const role = currentUser?.role || null;
    const allowed = getAllowedTabsForRole(role);

    for (const btn of document.querySelectorAll('#portalTabs .tab-btn')) {
      const tab = btn.dataset.tab;
      btn.hidden = !allowed.includes(tab);
    }

    if (preferredTab && allowed.includes(preferredTab)) {
      activeTab = preferredTab;
    } else if (!allowed.includes(activeTab)) {
      activeTab = allowed[0];
    }

    for (const btn of document.querySelectorAll('#portalTabs .tab-btn')) {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    }

    getById('tabBook').hidden = activeTab !== 'book';
    getById('tabHistory').hidden = activeTab !== 'history';
    getById('tabDriver').hidden = activeTab !== 'driver';
    getById('tabAdmin').hidden = activeTab !== 'admin';
    updateIntroForRoleAndTab(role, activeTab);
    window.dispatchEvent(new CustomEvent('cloudride:tab-shown', { detail: activeTab }));
  }

  function applySession(user, driver = null, { autoSwitchRoleTab = false } = {}) {
    sessionVersion++;
    if (user?.id !== currentUser?.id) {
      resetDriverMapInstance();
      placeNames.clear();
      adminAddressQueue = Promise.resolve();
      for (const id of ['tabHistory', 'tabDriver', 'tabAdmin']) getById(id).replaceChildren();
      expandedRideIds.clear();
      lastHealthSnapshot = null;
    }
    const prevRole = currentUser?.role || null;
    currentUser = user || null;
    currentDriver = driver || null;
    driverOnTrip = false;
    window.__cloudrideAuthUser = currentUser;
    window.__cloudrideAuthToken = token;
    if (document.body) document.body.dataset.role = currentUser?.role || '';

    const trigger = getById('authTrigger');
    const chip = getById('authUserChip');
    const workspace = getById('appWorkspace');
    const modal = getById('authModal');
    const closeBtn = getById('authClose');

    if (currentUser) {
      if (trigger) trigger.hidden = true;
      if (chip) chip.hidden = false;
      if (workspace) workspace.hidden = false;
      if (modal) {
        modal.hidden = true;
        modal.classList.remove('auth-gate-mode');
      }
      if (closeBtn) closeBtn.hidden = false;
      getById('authUserName').textContent = currentUser.name;

      const roleBadge = getById('authRoleBadge');
      roleBadge.textContent = ROLE_LABELS[currentUser.role] || currentUser.role;
      roleBadge.className = `role-badge role-${currentUser.role}`;
    } else {
      // Chưa đăng nhập -> khóa toàn bộ không gian làm việc, chỉ hiện cổng đăng nhập
      if (trigger) trigger.hidden = true;
      if (chip) chip.hidden = true;
      if (workspace) workspace.hidden = true;
      if (modal) {
        modal.classList.add('auth-gate-mode');
        modal.hidden = false;
      }
      if (closeBtn) closeBtn.hidden = true;
      if (getById('authPassword')) getById('authPassword').value = '';
      setAuthMode('login');
    }

    let preferredTab = null;
    if (autoSwitchRoleTab || currentUser?.role !== prevRole) {
      if (currentUser?.role === 'driver') preferredTab = 'driver';
      else if (currentUser?.role === 'admin') preferredTab = 'admin';
      else if (currentUser?.role === 'customer' || !currentUser) preferredTab = 'book';
    }

    syncRoleTabVisibility({ preferredTab });
    if (currentUser?.role === 'driver') openDriverTab();
    else renderActiveTab();
    window.dispatchEvent(
      new CustomEvent('cloudride:auth-changed', {
        detail: { user: currentUser, driver: currentDriver }
      })
    );
  }

  // ==================== 4. HỘP THOẠI ĐĂNG NHẬP VÀ ĐĂNG KÝ ====================

  function openAuthModal(defaultMode = 'login', defaultRole = 'customer') {
    setAuthMode(defaultMode);
    if (defaultMode === 'register') {
      getById('authRole').value = defaultRole;
      toggleDriverFields();
    }
    const modal = getById('authModal');
    const closeBtn = getById('authClose');
    if (modal) {
      modal.classList.toggle('auth-gate-mode', !currentUser);
      modal.hidden = false;
    }
    if (closeBtn) closeBtn.hidden = !currentUser;
    getById('authFeedback').hidden = true;
  }

  function closeAuthModal() {
    if (!currentUser) return;
    getById('authModal').hidden = true;
  }

  function setAuthMode(mode) {
    authMode = mode;
    const isLogin = mode === 'login';
    getById('authModeLogin').classList.toggle('active', isLogin);
    getById('authModeRegister').classList.toggle('active', !isLogin);
    getById('authRegisterFields').hidden = isLogin;
    getById('authSubmitBtn').textContent = isLogin ? 'Đăng nhập' : 'Tạo tài khoản';

    const titleEl = getById('authModalTitle');
    if (titleEl) {
      titleEl.textContent = isLogin ? 'Đăng nhập CloudRide' : 'Đăng ký tài khoản CloudRide';
    }

    const phoneLabel = getById('authPhoneLabel');
    const phoneInput = getById('authPhone');
    const passwordInput = getById('authPassword');
    if (phoneLabel) {
      phoneLabel.textContent = 'Số điện thoại';
    }
    if (phoneInput) {
      phoneInput.placeholder = isLogin ? 'VD: 0901234567' : 'VD: 0901234567 (10 số)';
      phoneInput.autocomplete = isLogin ? 'username' : 'tel';
      phoneInput.inputMode = isLogin ? 'text' : 'tel';
    }
    if (passwordInput) {
      passwordInput.placeholder = isLogin ? 'Nhập mật khẩu' : 'Tối thiểu 6 ký tự';
      passwordInput.autocomplete = isLogin ? 'current-password' : 'new-password';
    }

    getById('authFeedback').hidden = true;
    toggleDriverFields();
  }

  function toggleDriverFields() {
    const show = authMode === 'register' && getById('authRole').value === 'driver';
    getById('authDriverFields').hidden = !show;
  }

  function switchTab(tabName) {
    const allowed = getAllowedTabsForRole(currentUser?.role || null);
    if (!allowed.includes(tabName)) tabName = allowed[0];
    syncRoleTabVisibility({ preferredTab: tabName });
    renderActiveTab();
  }

  // ==================== 5. THẺ CHUYẾN ĐI DÙNG CHUNG (KHÁCH VÀ TÀI XẾ) ====================

  // Nút thao tác dành riêng cho Tài xế trên thẻ chuyến
  function buildDriverRideActions(ride, { isOffer, cooldownUntilMs, onUpdated }) {
    const rideStatus = ride.status;
    const buttons = [];

    if (isOffer && rideStatus === 'SEARCHING') {
      const cooldownSec = Math.max(0, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
      const acceptBtn = createElement(
        'button',
        'primary compact-btn',
        cooldownSec > 0 ? `Chờ đồng bộ vị trí (${cooldownSec}s)…` : 'Chấp nhận chuyến'
      );
      acceptBtn.type = 'button';
      acceptBtn.dataset.acceptOfferBtn = '1';
      acceptBtn.disabled = cooldownSec > 0;
      acceptBtn.onclick = () => respondOffer(ride.id, 'accept', acceptBtn, onUpdated);

      const rejectBtn = createElement('button', 'secondary danger-btn', 'Từ chối');
      rejectBtn.type = 'button';
      rejectBtn.onclick = () => respondOffer(ride.id, 'reject', rejectBtn, onUpdated);
      buttons.push(acceptBtn, rejectBtn);
    } else if (rideStatus === 'ASSIGNED') {
      const arrivedBtn = createElement('button', 'primary compact-btn', 'Đã đến điểm đón');
      arrivedBtn.type = 'button';
      arrivedBtn.onclick = () => updateRideStatus(ride.id, 'ARRIVED', arrivedBtn, onUpdated);
      buttons.push(arrivedBtn);
    } else if (rideStatus === 'ARRIVED') {
      const startBtn = createElement('button', 'primary compact-btn', 'Đã đón khách — Bắt đầu chạy');
      startBtn.type = 'button';
      startBtn.onclick = () => updateRideStatus(ride.id, 'IN_PROGRESS', startBtn, onUpdated);
      buttons.push(startBtn);
    } else if (rideStatus === 'IN_PROGRESS') {
      const finishLabel = ride.payment?.method === 'cash' ? 'Hoàn thành và Thu tiền' : 'Hoàn thành chuyến';
      const finishBtn = createElement('button', 'primary compact-btn', finishLabel);
      finishBtn.type = 'button';
      finishBtn.onclick = () => updateRideStatus(ride.id, 'COMPLETED', finishBtn, onUpdated);
      buttons.push(finishBtn);
    }

    if (['ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(rideStatus)) {
      const cancelLabel = rideStatus === 'IN_PROGRESS' ? 'Hủy sự cố' : 'Hủy chuyến';
      const cancelBtn = createElement('button', 'secondary danger-btn', cancelLabel);
      cancelBtn.type = 'button';
      cancelBtn.onclick = () => {
        let reason = '';
        if (rideStatus === 'IN_PROGRESS') {
          const input = prompt('Nhập lý do hủy sự cố giữa chuyến:', 'Xe gặp sự cố kỹ thuật');
          if (input === null) return;
          reason = input.trim();
        }
        updateRideStatus(ride.id, 'CANCELLED', cancelBtn, onUpdated, reason);
      };
      buttons.push(cancelBtn);
    }

    if (ride.paymentSyncPending) {
      const retryPayBtn = createElement('button', 'secondary active', 'Thử chốt thanh toán lại');
      retryPayBtn.type = 'button';
      retryPayBtn.onclick = () => retryPaymentSync(ride.id, retryPayBtn, onUpdated);
      buttons.push(retryPayBtn);
    }

    return buttons;
  }

  // Nút thao tác dành riêng cho Khách hàng trên thẻ chuyến
  function buildCustomerRideActions(ride, onUpdated) {
    if (!['SEARCHING', 'ASSIGNED', 'ARRIVED'].includes(ride.status)) return [];
    const cancelBtn = createElement('button', 'secondary danger-btn', 'Hủy chuyến');
    cancelBtn.type = 'button';
    cancelBtn.onclick = () => updateRideStatus(ride.id, 'CANCELLED', cancelBtn, onUpdated);
    return [cancelBtn];
  }

  // Các chuyến cũ hoặc ghim chưa có địa chỉ dùng tra cứu ngược. Mỗi tọa độ
  // dùng chung một yêu cầu kể cả khi danh sách được vẽ lại sau 3 giây.
  const placeNames = new Map();
  let adminAddressQueue = Promise.resolve();

  function lookupPlace(point, queueForAdmin = false) {
    const key = `${point.lat},${point.lng}`;
    if (placeNames.has(key)) return placeNames.get(key);
    const session = sessionVersion;
    const fetchLabel = async () => {
      if (session !== sessionVersion) return '';
      const data = await callPortalApi(`places/reverse?lat=${point.lat}&lng=${point.lng}`);
      const result = data?.results?.[0];
      const label = typeof result?.label === 'string' ? result.label.trim() : '';
      if (!label) return '';
      const address = typeof result.address === 'string' ? result.address.trim() : '';
      return { label, address, area: result.match === 'area' };
    };

    // Danh sách quản trị có thể dài hơn hàng đợi của Gateway. Mỗi lần chỉ
    // tra một xe, không giữ các yêu cầu tìm địa chỉ của khách phía sau cả danh sách.
    const lookup = (queueForAdmin ? adminAddressQueue.then(fetchLabel) : fetchLabel()).catch(() => '');
    if (queueForAdmin) adminAddressQueue = lookup;
    if (placeNames.size >= 250) placeNames.delete(placeNames.keys().next().value);
    placeNames.set(key, lookup);
    lookup.then(place => {
      if (!place) setTimeout(() => {
        if (placeNames.get(key) === lookup) placeNames.delete(key);
      }, 60000);
    });
    return lookup;
  }

  function placeLine(prefix, address, point) {
    const line = createElement('p', 'muted', prefix + (address || 'Đang tra địa chỉ…'));
    if (address) return line;
    lookupPlace(point).then(place => {
      const text = place ? (place.area ? 'Khu vực lân cận: ' : 'Gần ') + place.label : 'Vị trí đã ghim trên bản đồ';
      line.textContent = prefix + text;
    });
    return line;
  }

  function buildRideCard(ride, { perspective, onUpdated, isOffer = false, cooldownUntilMs = 0 }) {
    const card = createElement(
      'article',
      isOffer ? 'portal-ride-card card offer-alert-card' : 'portal-ride-card card'
    );

    const shortCode = ride.shortCode || 'CR-' + ride.id.slice(0, 6).toUpperCase();
    const top = createElement('div', 'portal-ride-top');
    const idWrap = createElement('div', '');
    idWrap.append(
      createElement('strong', '', isOffer ? `Chuyến đi mới #${shortCode}` : `Chuyến #${shortCode}`),
      createElement('small', 'muted', ` · ${formatVnDateTime(ride.createdAt)}`)
    );

    const pills = createElement('div', 'portal-pills');
    const rideStatus = ride.status || 'SEARCHING';
    const statusPill = createElement(
      'span',
      `status-pill st-${rideStatus}`,
      RIDE_STATUS_LABELS[rideStatus] || rideStatus
    );

    const payStatus = ride.payment?.status || 'PENDING';
    let payText = PAYMENT_LABELS[payStatus] || payStatus;
    if (ride.payment?.method === 'demo' && payStatus === 'CAPTURED') payText = 'Đã thanh toán giả lập';
    if (ride.payment?.method === 'cash' && payStatus === 'CAPTURED') payText = 'Đã thu tiền mặt';
    if (ride.paymentSyncPending) payText = 'Chờ đồng bộ thanh toán';
    const payPill = createElement('span', `status-pill pay-${payStatus}`, payText);
    pills.append(statusPill, payPill);
    top.append(idWrap, pills);

    const info = createElement('div', 'portal-ride-meta');
    if (ride.driver) {
      info.append(
        createElement('p', '', `Tài xế: ${ride.driver.name} (${ride.driver.vehicle} · ${ride.driver.plate})`)
      );
    } else if (rideStatus === 'SEARCHING') {
      info.append(
        createElement('p', '', perspective === 'driver' ? 'Chuyến mới gần bạn' : 'Đang tìm tài xế gần bạn')
      );
    }

    const methodLabel = ride.payment?.method === 'cash' ? 'Tiền mặt' : 'Ví trực tuyến giả lập';
    info.append(
      createElement(
        'p',
        '',
        `Quãng đường: ${formatKm(ride.distanceKm)} · ~${ride.durationMin || 1} phút · Giá: ${formatVnd(ride.fare)} (${methodLabel})`
      ),
      placeLine('Đón: ', ride.pickupAddress, ride.pickup),
      placeLine('Đến: ', ride.destinationAddress, ride.destination)
    );

    if (ride.simulatedDriverPos && ['ASSIGNED', 'IN_PROGRESS'].includes(rideStatus)) {
      const sim = ride.simulatedDriverPos;
      info.append(
        createElement(
          'p',
          'driver-eta',
          rideStatus === 'ASSIGNED'
            ? `Xe đang tới điểm đón: còn ${formatKm(sim.remainingKm)} (~${sim.remainingMin} phút)`
            : `Đang chở khách: còn ${formatKm(sim.remainingKm)} (~${sim.remainingMin} phút)`
        )
      );
    }

    if (isOffer && ride.offerExpiresAt) {
      const secLeft = Math.max(0, Math.ceil((Date.parse(ride.offerExpiresAt) - Date.now()) / 1000));
      info.append(
        createElement('p', 'searching-countdown', `Thời gian nhận chuyến còn lại: ${formatCountdownSec(secLeft)}`)
      );
    }

    if (rideStatus === 'CANCELLED' && ride.cancelReason) {
      info.append(createElement('p', 'portal-notice', `Lý do hủy: ${ride.cancelReason}`));
    }
    if (ride.paymentSyncPending) {
      info.append(
        createElement(
          'p',
          'portal-notice',
          'Cảnh báo: Giao dịch thanh toán chưa đồng bộ xong (Payment Service gián đoạn lúc chốt).'
        )
      );
    }

    card.append(top, info);

    const actions = createElement('div', 'portal-card-actions');
    const actionButtons =
      perspective === 'driver'
        ? buildDriverRideActions(ride, { isOffer, cooldownUntilMs, onUpdated })
        : perspective === 'customer'
          ? buildCustomerRideActions(ride, onUpdated)
          : [];
    if (actionButtons.length) {
      actions.append(...actionButtons);
      card.append(actions);
    }
    return card;
  }

  async function respondOffer(rideId, action, btn, onUpdated) {
    btn.disabled = true;
    try {
      await callPortalApi(`rides/${encodeURIComponent(rideId)}/respond`, {
        method: 'POST',
        body: { action }
      });
      await onUpdated();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  }

  async function updateRideStatus(rideId, status, btn, onUpdated, reason = '') {
    btn.disabled = true;
    try {
      const body = { status };
      if (reason) body.reason = reason;
      await callPortalApi(`rides/${encodeURIComponent(rideId)}/status`, {
        method: 'PATCH',
        body
      });
      await onUpdated();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  }

  async function retryPaymentSync(rideId, btn, onUpdated) {
    const session = sessionVersion;
    btn.disabled = true;
    try {
      await callPortalApi(`rides/${encodeURIComponent(rideId)}/retry-payment`, {
        method: 'POST',
        body: {}
      });
      if (session === sessionVersion) await onUpdated();
    } catch (err) {
      if (session !== sessionVersion) return;
      alert(err.message);
      btn.disabled = false;
    }
  }

  // ==================== 6. TAB LỊCH SỬ CHUYẾN ĐI VÀ GIAO DỊCH ====================

  async function renderHistoryTab({ silent = false } = {}) {
    const canRender = beginRender('history');
    const panel = getById('tabHistory');
    if (!currentUser) {
      panel.replaceChildren();
      return;
    }

    const wrap = createElement('div', 'portal-wrap');
    const head = createElement('div', 'portal-head');
    const titleBox = createElement('div', '');
    titleBox.append(
      createElement('h2', '', `Lịch sử chuyến đi — ${currentUser.name}`),
      createElement('p', 'muted', 'Tự động đồng bộ mỗi 3 giây theo giờ Việt Nam.')
    );
    head.append(titleBox);

    const listBox = createElement('div', 'portal-list');
    if (!silent) {
      listBox.append(createElement('p', 'muted', 'Đang tải lịch sử chuyến đi…'));
      wrap.append(head, listBox);
      panel.replaceChildren(wrap);
    }

    try {
      const query =
        currentUser.role === 'driver' && currentUser.driverId
          ? 'rides?driverId=' + encodeURIComponent(currentUser.driverId)
          : 'rides?userId=' + encodeURIComponent(currentUser.id);
      const results = await callPortalApi(query);
      if (!canRender()) return;
      const rides = currentUser.role === 'driver'
        ? results.filter(ride => ride.driverId === currentUser.driverId)
        : results;

      const completedCount = rides.filter(ride => ride.status === 'COMPLETED').length;
      const capturedTotal = rides
        .filter(ride => ride.payment?.status === 'CAPTURED')
        .reduce((sum, ride) => sum + (ride.fare || 0), 0);

      const stats = createElement('div', 'portal-stats');
      for (const [label, value] of [
        ['Tổng chuyến', String(rides.length)],
        ['Đã hoàn thành', String(completedCount)],
        [currentUser.role === 'driver' ? 'Doanh thu đã chốt' : 'Đã thanh toán', formatVnd(capturedTotal)]
      ]) {
        const statCard = createElement('div', 'card stat-card');
        statCard.append(createElement('small', 'muted', label), createElement('strong', '', value));
        stats.append(statCard);
      }

      if (!rides.length) {
        listBox.replaceChildren(createElement('p', 'muted', 'Chưa có chuyến nào cho tài khoản này.'));
      } else {
        const perspective = currentUser.role === 'driver' ? 'driver' : 'customer';
        listBox.replaceChildren(
          ...rides.map(ride => buildRideCard(ride, { perspective, onUpdated: renderHistoryTab }))
        );
      }
      wrap.replaceChildren(head, stats, listBox);
      panel.replaceChildren(wrap);
    } catch (err) {
      if (!silent) {
        listBox.replaceChildren(createElement('p', 'feedback-error', err.message));
      }
    }
  }

  // ==================== 7. TAB TÀI XẾ: BẢN ĐỒ VỊ TRÍ, ONLINE/OFFLINE VÀ NHẬN CHUYẾN ====================

  function resetDriverMapInstance() {
    if (driverMap) {
      try {
        driverMap.remove();
      } catch {
        // ignore
      }
    }
    driverMap = null;
    driverMapMarker = null;
    driverRideRouteLayer = null;
    driverPickupMarker = null;
    lastDriverPin = null;
    lastDriverCoordKey = '';
    lastDriverAddress = '';
    if (driverCooldownTimer) {
      clearInterval(driverCooldownTimer);
      driverCooldownTimer = null;
    }
    currentDriverCooldownUntilMs = 0;
  }

  function syncDriverCooldownUi() {
    const noticeBox = getById('driverStatusNotice');
    const secLeft = Math.max(0, Math.ceil((currentDriverCooldownUntilMs - Date.now()) / 1000));

    let banner = getById('driverCooldownBanner');
    if (secLeft > 0) {
      if (noticeBox) {
        if (!banner) {
          banner = createElement('p', 'portal-notice', '');
          banner.id = 'driverCooldownBanner';
          noticeBox.prepend(banner);
        }
        banner.textContent = `⏳ Vừa đổi vị trí — đồng bộ tọa độ xong sau ${secLeft}s mới có thể nhận chuyến.`;
      }
    } else if (banner) {
      banner.remove();
    }

    for (const btn of document.querySelectorAll('[data-accept-offer-btn="1"]')) {
      if (secLeft > 0) {
        btn.disabled = true;
        btn.textContent = `Chờ đồng bộ vị trí (${secLeft}s)…`;
      } else {
        btn.disabled = false;
        btn.textContent = 'Chấp nhận chuyến';
      }
    }

    if (secLeft <= 0 && driverCooldownTimer) {
      clearInterval(driverCooldownTimer);
      driverCooldownTimer = null;
      currentDriverCooldownUntilMs = 0;
    }
  }

  function startDriverCooldownTimer(cooldownUntilMs) {
    currentDriverCooldownUntilMs = cooldownUntilMs || 0;
    syncDriverCooldownUi();
    if (currentDriverCooldownUntilMs > Date.now() && !driverCooldownTimer) {
      driverCooldownTimer = setInterval(syncDriverCooldownUi, 1000);
    }
  }

  function canMoveDriver(driverId) {
    return !driverOnTrip && currentDriver?.id === driverId && currentDriver.approvalStatus === 'approved';
  }

  async function saveDriverLocation(driverId, lat, lng, { recenter = true } = {}) {
    // GPS có thể trả kết quả sau khi tài xế nhận chuyến.
    if (!canMoveDriver(driverId)) return;
    await callPortalApi(`drivers/${encodeURIComponent(driverId)}/location`, {
      method: 'PATCH',
      body: { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) }
    });
    lastDriverCoordKey = '';
    await renderDriverTab({ silent: true, recenter });
  }

  function updateDriverAddressText(lat, lng) {
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const addrEl = getById('driverAddressText');
    if (!addrEl) return;
    if (key === lastDriverCoordKey) {
      if (lastDriverAddress) addrEl.textContent = lastDriverAddress;
      return;
    }
    lastDriverCoordKey = key;
    lastDriverAddress = '';
    const session = sessionVersion;
    addrEl.textContent = 'Đang xác định khu vực hiện tại…';
    callPortalApi(`places/reverse?lat=${lat}&lng=${lng}`)
      .then(data => {
        if (session !== sessionVersion || key !== lastDriverCoordKey) return;
        const label = data?.results?.[0]?.label;
        lastDriverAddress = label ? `Vị trí hiện tại: ${label}` : 'Đã cập nhật vị trí trên bản đồ';
        if (getById('driverAddressText')) getById('driverAddressText').textContent = lastDriverAddress;
      })
      .catch(() => {
        if (session !== sessionVersion || key !== lastDriverCoordKey) return;
        lastDriverAddress = 'Đã chọn vị trí trên bản đồ';
        if (getById('driverAddressText')) getById('driverAddressText').textContent = lastDriverAddress;
      });
  }

  function initOrUpdateDriverMap(driver, activeRide, { recenter = false } = {}) {
    const mapBox = getById('driverMap');
    if (!mapBox || typeof L === 'undefined') return;

    const canEdit = () => canMoveDriver(driver.id);
    const simPos = activeRide?.simulatedDriverPos;
    const pinLat = simPos && ['ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(activeRide.status) ? simPos.lat : driver.lat;
    const pinLng = simPos && ['ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(activeRide.status) ? simPos.lng : driver.lng;
    lastDriverPin = [pinLat, pinLng];
    const isFirstMount = !driverMap;

    if (!driverMap) {
      driverMap = L.map(mapBox).setView([pinLat, pinLng], 15);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap'
      }).addTo(driverMap);

      driverMapMarker =
        typeof L.marker === 'function' && typeof L.divIcon === 'function'
          ? L.marker([pinLat, pinLng], {
              draggable: canEdit(),
              icon: L.divIcon({
                className: 'map-pin-wrap',
                html: '<span class="map-pin map-pin-driver">🚕</span>',
                iconSize: [26, 26],
                iconAnchor: [13, 13]
              })
            }).addTo(driverMap)
          : L.circleMarker([pinLat, pinLng], {
              radius: 9,
              color: '#fff',
              weight: 3,
              fillColor: '#2563eb',
              fillOpacity: 1
            }).addTo(driverMap);

      if (driverMapMarker.on) {
        driverMapMarker.on('dragend', () => {
          if (!canEdit()) return;
          const pos = driverMapMarker.getLatLng();
          saveDriverLocation(driver.id, pos.lat, pos.lng).catch(err => alert(err.message));
        });
      }

      driverMap.on('click', e => {
        if (!canEdit()) return;
        saveDriverLocation(driver.id, e.latlng.lat, e.latlng.lng).catch(err => alert(err.message));
      });
    } else if (driverMapMarker && typeof driverMapMarker.setLatLng === 'function') {
      driverMapMarker.setLatLng([pinLat, pinLng]);
    }

    if (driverMapMarker?.dragging) {
      if (canEdit()) driverMapMarker.dragging.enable();
      else driverMapMarker.dragging.disable();
    }

    if (driverRideRouteLayer) {
      driverMap.removeLayer(driverRideRouteLayer);
      driverRideRouteLayer = null;
    }
    if (driverPickupMarker) {
      driverMap.removeLayer(driverPickupMarker);
      driverPickupMarker = null;
    }

    if (activeRide && ['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(activeRide.status)) {
      const targetPt = activeRide.status === 'IN_PROGRESS' ? activeRide.destination : activeRide.pickup;
      driverPickupMarker = L.circleMarker([targetPt.lat, targetPt.lng], {
        radius: 8,
        color: '#fff',
        weight: 2,
        fillColor: activeRide.status === 'IN_PROGRESS' ? '#f2a33a' : '#16a779',
        fillOpacity: 1
      }).addTo(driverMap);

      const routeCoords =
        activeRide.status === 'ASSIGNED' && Array.isArray(activeRide.approachRoute?.coordinates)
          ? activeRide.approachRoute.coordinates
          : Array.isArray(activeRide.routeGeometry)
            ? activeRide.routeGeometry
            : null;
      if (routeCoords && routeCoords.length >= 2) {
        driverRideRouteLayer = L.polyline(routeCoords, { color: '#0d7a5f', weight: 3 }).addTo(driverMap);
      }
    }

    if (isFirstMount || recenter) {
      requestAnimationFrame(() =>
        setTimeout(() => {
          if (driverMap && lastDriverPin) {
            driverMap.invalidateSize();
            driverMap.setView(lastDriverPin, 15, { animate: false });
          }
        }, 60)
      );
    } else {
      requestAnimationFrame(() => driverMap?.invalidateSize());
    }
  }

  function ensureDriverShell() {
    const panel = getById('tabDriver');
    if (getById('driverPortalWrap')) return;

    resetDriverMapInstance();
    const wrap = createElement('div', 'portal-wrap');
    wrap.id = 'driverPortalWrap';

    const heroCard = createElement('div', 'portal-head card driver-hero');
    heroCard.id = 'driverHeroCard';

    const mapCard = createElement('div', 'card portal-subcard');
    mapCard.id = 'driverMapCard';
    const mapHead = createElement('div', 'portal-head');
    const mapTitle = createElement('div', '');
    const addrLine = createElement('p', 'muted', 'Nhấn hoặc kéo ghim trên bản đồ để cập nhật vị trí.');
    addrLine.id = 'driverAddressText';
    mapTitle.append(createElement('h3', '', 'Bản đồ vị trí tài xế'), addrLine);
    const locateBtn = createElement('button', 'locate', '📍 Vị trí của tôi');
    locateBtn.id = 'driverLocateBtn';
    locateBtn.type = 'button';
    locateBtn.onclick = () => {
      if (!navigator.geolocation) {
        const el = getById('driverAddressText');
        if (el) el.textContent = 'Trình duyệt không hỗ trợ định vị. Hãy chạm bản đồ hoặc chọn khu vực mẫu.';
        return;
      }
      const targetId = currentUser?.driverId;
      const session = sessionVersion;
      if (!targetId || !canMoveDriver(targetId)) return;
      locateBtn.disabled = true;
      locateBtn.textContent = 'Đang định vị…';
      navigator.geolocation.getCurrentPosition(
        async pos => {
          if (session !== sessionVersion) return;
          try {
            await saveDriverLocation(targetId, pos.coords.latitude, pos.coords.longitude, { recenter: true });
          } catch (err) {
            alert(err.message);
          } finally {
            locateBtn.disabled = !canMoveDriver(targetId);
            locateBtn.textContent = '📍 Vị trí của tôi';
          }
        },
        () => {
          if (session !== sessionVersion) return;
          locateBtn.disabled = !canMoveDriver(targetId);
          locateBtn.textContent = '📍 Vị trí của tôi';
          if (locateBtn.disabled) return;
          const el = getById('driverAddressText');
          if (el) el.textContent = 'Chưa lấy được vị trí trình duyệt. Hãy chạm vào bản đồ để chọn vị trí.';
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    };
    mapHead.append(mapTitle, locateBtn);

    const presetRow = createElement('div', 'portal-quick-actions');
    presetRow.id = 'driverPresetRow';

    const mapBox = createElement('div', 'driver-map');
    mapBox.id = 'driverMap';

    const statusNoticeBox = createElement('div', '');
    statusNoticeBox.id = 'driverStatusNotice';

    mapCard.append(mapHead, presetRow, mapBox, statusNoticeBox);

    const offersBox = createElement('div', 'portal-list');
    offersBox.id = 'driverOffersBox';

    const ridesHead = createElement('div', 'portal-head');
    ridesHead.append(createElement('h3', '', 'Chuyến đang thực hiện và Lịch sử gần đây'));

    const ridesBox = createElement('div', 'portal-list');
    ridesBox.id = 'driverRidesBox';

    wrap.append(heroCard, offersBox, mapCard, ridesHead, ridesBox);
    panel.replaceChildren(wrap);
  }

  function renderDriverHeroCard(driver, approval, canOperate, isOnline) {
    const heroCard = getById('driverHeroCard');
    const heroInfo = createElement('div', '');
    heroInfo.append(
      createElement('h2', '', driver.name),
      createElement('p', 'muted', `${driver.vehicle} · Biển số: ${driver.plate}`)
    );

    const heroRight = createElement('div', 'portal-pills');
    heroRight.append(
      createElement('span', `status-pill ap-${approval}`, APPROVAL_LABELS[approval] || approval)
    );

    if (canOperate) {
      const toggleBtn = createElement(
        'button',
        isOnline ? 'driver-toggle-btn online' : 'driver-toggle-btn',
        isOnline ? '● Đang trực tuyến (Online)' : '○ Đang ngoại tuyến (Offline)'
      );
      toggleBtn.type = 'button';
      toggleBtn.id = 'driverAvailabilityBtn';
      toggleBtn.disabled = driverOnTrip;
      toggleBtn.onclick = async () => {
        toggleBtn.disabled = true;
        try {
          await callPortalApi(`drivers/${encodeURIComponent(driver.id)}/availability`, {
            method: 'PATCH',
            body: { isOnline: !isOnline }
          });
          await renderDriverTab({ silent: true });
        } catch (err) {
          alert(err.message);
          toggleBtn.disabled = false;
        }
      };
      heroRight.append(toggleBtn);
    }
    heroCard.replaceChildren(heroInfo, heroRight);
  }

  function renderDriverPresetButtons(driver, canOperate) {
    const presetRow = getById('driverPresetRow');
    presetRow.replaceChildren(
      ...LOCATION_PRESETS.map(preset => {
        const btn = createElement('button', 'secondary', preset.name);
        btn.type = 'button';
        btn.disabled = !canOperate;
        btn.onclick = () => {
          btn.disabled = true;
          saveDriverLocation(driver.id, preset.lat, preset.lng).catch(err => {
            alert(err.message);
            btn.disabled = false;
          });
        };
        return btn;
      })
    );
  }

  function renderDriverStatusNotice(driver, approval, canOperate) {
    const noticeBox = getById('driverStatusNotice');
    noticeBox.replaceChildren();
    if (canOperate) {
      if (driverOnTrip) {
        noticeBox.append(createElement('p', 'portal-notice', 'Vị trí xe đang cập nhật theo chuyến. Bạn có thể đổi vị trí hoặc tắt trực tuyến khi kết thúc chuyến.'));
      }
      return;
    }

    const statusText = APPROVAL_LABELS[approval] || approval;
    const reasonText = driver.note ? ` Lý do: ${driver.note}.` : '';
    noticeBox.append(
      createElement(
        'p',
        'feedback-error',
        `Tài xế đang ở trạng thái “${statusText}” nên chưa thể bật trực tuyến hoặc nhận chuyến.${reasonText}`
      )
    );

    if (approval === 'rejected' && currentUser.driverId === driver.id) {
      const resubmitForm = createElement('div', 'portal-resubmit-form');
      const vehicleInput = createElement('input', '');
      vehicleInput.value = driver.vehicle || '';
      vehicleInput.placeholder = 'Tên phương tiện';
      const plateInput = createElement('input', '');
      plateInput.value = driver.plate || '';
      plateInput.placeholder = 'Biển số xe';
      const resubmitBtn = createElement('button', 'primary compact-btn', 'Nộp lại hồ sơ');
      resubmitBtn.type = 'button';
      resubmitBtn.onclick = async () => {
        resubmitBtn.disabled = true;
        try {
          await callPortalApi(`drivers/${encodeURIComponent(driver.id)}/resubmit`, {
            method: 'POST',
            body: { vehicle: vehicleInput.value.trim(), plate: plateInput.value.trim() }
          });
          await renderDriverTab({ silent: true });
        } catch (err) {
          alert(err.message);
          resubmitBtn.disabled = false;
        }
      };
      resubmitForm.append(vehicleInput, plateInput, resubmitBtn);
      noticeBox.append(resubmitForm);
    }
  }

  async function renderDriverTab({ silent = false, recenter = false } = {}) {
    const canRender = beginRender('driver');
    const panel = getById('tabDriver');
    if (currentUser?.role !== 'driver' || !currentUser.driverId) {
      resetDriverMapInstance();
      panel.replaceChildren();
      return;
    }

    ensureDriverShell();
    const targetDriverId = currentUser.driverId;

    try {
      const [driver, rides] = await Promise.all([
        callPortalApi('drivers/' + encodeURIComponent(targetDriverId)),
        callPortalApi('rides?driverId=' + encodeURIComponent(targetDriverId))
      ]);
      if (!canRender()) return;
      currentDriver = driver;
      const approval = driver.approvalStatus || 'approved';
      const canOperate = approval === 'approved';
      const isOnline = canOperate && Boolean(driver.isOnline);
      const myRides = rides.filter(r => r.driverId === driver.id);
      const runningRide = myRides.find(r => ['ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(r.status));
      driverOnTrip = Boolean(runningRide);

      renderDriverHeroCard(driver, approval, canOperate, isOnline);

      const locateBtn = getById('driverLocateBtn');
      if (locateBtn && locateBtn.textContent !== 'Đang định vị…') {
        locateBtn.disabled = !canMoveDriver(driver.id);
      }

      renderDriverPresetButtons(driver, canMoveDriver(driver.id));
      renderDriverStatusNotice(driver, approval, canOperate);

      // 3. Phân tách Chuyến đi đang mở gần bạn (ai nhận trước được trước) và Chuyến đã gán
      const cooldownUntilMs = Date.parse(driver.locationCooldownUntil || '') || 0;
      const rejectedByMe = ride => Array.isArray(ride.rejectedDriverIds) && ride.rejectedDriverIds.includes(driver.id);
      const offers = isOnline && !driverOnTrip ? rides.filter(r => r.status === 'SEARCHING' && !rejectedByMe(r)) : [];

      const offersBox = getById('driverOffersBox');
      if (offers.length) {
        offersBox.replaceChildren(
          createElement('h3', '', `Chuyến đi đang chờ nhận gần bạn (${offers.length}) — Ai nhận trước được trước`),
          ...offers.map(r =>
            buildRideCard(r, {
              perspective: 'driver',
              onUpdated: renderDriverTab,
              isOffer: true,
              cooldownUntilMs
            })
          )
        );
      } else {
        offersBox.replaceChildren();
      }
      startDriverCooldownTimer(cooldownUntilMs);

      const ridesBox = getById('driverRidesBox');
      if (!myRides.length) {
        ridesBox.replaceChildren(createElement('p', 'muted', 'Hiện chưa có chuyến nào được gán cho bạn.'));
      } else {
        ridesBox.replaceChildren(
          ...myRides.map(r => buildRideCard(r, { perspective: 'driver', onUpdated: renderDriverTab }))
        );
      }

      // 4. Giữ nguyên instance bản đồ Tài xế, chỉ cập nhật ghim và địa chỉ
      if (driverOnTrip) {
        lastDriverCoordKey = '';
        getById('driverAddressText').textContent = 'Đang hiển thị vị trí mô phỏng theo hành trình.';
      } else {
        updateDriverAddressText(driver.lat, driver.lng);
      }
      initOrUpdateDriverMap(driver, runningRide || offers[0] || null, { recenter });
    } catch (err) {
      if (!silent && canRender()) {
        const ridesBox = getById('driverRidesBox');
        if (ridesBox) ridesBox.replaceChildren(createElement('p', 'feedback-error', err.message));
      }
    }
  }

  // ==================== 8. TAB QUẢN TRỊ VÀ HỆ THỐNG (HEALTH + EVENT LOG + RBAC) ====================

  function buildEventTimeline(events = []) {
    const timeline = createElement('div', 'event-timeline');
    if (!events.length) {
      timeline.append(createElement('p', 'muted', 'Chưa có sự kiện nào được ghi nhận.'));
      return timeline;
    }
    for (const ev of events) {
      const isErr = ev.status >= 400;
      const item = createElement('div', isErr ? 'event-item err' : 'event-item');
      const header = createElement('strong', '', `[${formatVnTime(ev.timestamp)}] ${ev.source.toUpperCase()} → ${ev.target.toUpperCase()} · ${ev.action}`);
      const meta = createElement(
        'div',
        'muted',
        `reqId: ${ev.requestId} · HTTP ${ev.status} · ${ev.durationMs}ms${ev.detail ? ' — ' + ev.detail : ''}`
      );
      item.append(header, meta);
      timeline.append(item);
    }
    return timeline;
  }

  async function fetchAdminHealthIfDue(force = false) {
    const now = Date.now();
    const session = sessionVersion;
    if (!force && lastHealthSnapshot && now - lastHealthFetchedAt < 9500) {
      return lastHealthSnapshot;
    }
    try {
      const headers = token ? { authorization: 'Bearer ' + token } : {};
      const res = await fetch('/api/health', { headers });
      const data = await res.json();
      if (session !== sessionVersion || now < lastHealthFetchedAt) return lastHealthSnapshot;
      lastHealthSnapshot = data;
      lastHealthFetchedAt = now;
      return data;
    } catch {
      if (session === sessionVersion && now >= lastHealthFetchedAt) lastHealthSnapshot = null;
      return null;
    }
  }

  function buildAdminHealthSection(health) {
    const healthSection = createElement('div', 'card portal-subcard');
    const checkedStr = health?.checkedAt ? `Cập nhật lúc ${formatVnTime(health.checkedAt)}` : '';
    const hTop = createElement('div', 'portal-head');
    hTop.append(
      createElement('h3', '', 'Giám sát Microservices (System Health)'),
      createElement('small', 'muted', checkedStr)
    );
    healthSection.append(hTop);

    const healthGrid = createElement('div', 'admin-grid');
    const svcList = [
      ['user', 'User Service (:3001)'],
      ['driver', 'Driver Service (:3002)'],
      ['payment', 'Payment Service (:3003, ẩn)'],
      ['ride', 'Ride Service (:3004)']
    ];
    for (const [key, label] of svcList) {
      const st = health?.services?.[key] || 'unknown';
      const mode = health?.storage?.[key] || 'unknown';
      const ms = health?.latencies?.[key];
      const card = createElement('div', 'card health-card');
      const top = createElement('div', 'health-card-top');
      top.append(
        createElement('strong', '', label),
        createElement('span', st === 'ok' ? 'status-pill st-COMPLETED' : 'status-pill st-CANCELLED', st === 'ok' ? 'Sẵn sàng' : st)
      );
      card.append(
        top,
        createElement('p', 'muted', `Lưu trữ: ${mode.toUpperCase()} · Độ trễ: ${Number.isFinite(ms) ? ms + ' ms' : '—'}`)
      );
      healthGrid.append(card);
    }

    const archFlow = createElement('div', 'arch-flow');
    for (const node of ['Gateway (:3000)', '→', 'Ride (:3004)', '→', 'User (:3001) · Driver (:3002) · Payment (:3003) · OSRM']) {
      archFlow.append(createElement('span', node === '→' ? 'muted' : 'arch-node', node));
    }
    healthSection.append(healthGrid, archFlow);
    return healthSection;
  }

  function buildAdminEventLogSection(rides) {
    // Ghim các giao dịch chờ đồng bộ lên đầu, mỗi chuyến chỉ xuất hiện một lần.
    const pending = rides.filter(r => r.paymentSyncPending);
    const recent = rides.slice(0, 15).filter(r => !r.paymentSyncPending);
    const visible = [...pending, ...recent];
    const logSection = createElement('div', 'card portal-subcard');
    logSection.append(
      createElement('h3', '', `Nhật ký luồng sự kiện chuyến đi (${visible.length} chuyến)`),
      createElement('p', 'muted', 'Mỗi bước gọi từ Ride → User / Driver / Payment / OSRM đều được ghi lại kèm x-request-id và độ trễ thật.')
    );

    const logList = createElement('div', 'portal-list');
    if (!rides.length) {
      logList.append(createElement('p', 'muted', 'Chưa có chuyến đi nào trong hệ thống.'));
      logSection.append(logList);
      return logSection;
    }

    for (const r of visible) {
      const rCard = createElement('div', 'card health-card');
      const rTop = createElement('div', 'portal-ride-top');
      const rTitle = createElement('div', '');
      const shortCode = r.shortCode || 'CR-' + r.id.slice(0, 6).toUpperCase();
      rTitle.append(
        createElement('strong', '', `#${shortCode} `),
        createElement('code', '', r.id),
        createElement('small', 'muted', ` · ${formatVnDateTime(r.createdAt)}`)
      );
      const rPills = createElement('div', 'portal-pills');
      rPills.append(
        createElement('span', `status-pill st-${r.status}`, RIDE_STATUS_LABELS[r.status] || r.status),
        createElement(
          'span',
          `status-pill pay-${r.payment?.status || 'PENDING'}`,
          r.paymentSyncPending ? 'Chờ đồng bộ thanh toán' : PAYMENT_LABELS[r.payment?.status || 'PENDING']
        )
      );
      rTop.append(rTitle, rPills);

      const metaLine = createElement(
        'p',
        'muted',
        `Tài xế: ${r.driver?.name || r.offeredDriver?.name || 'Chưa gán'} · Giá: ${formatVnd(r.fare)} · ${r.events?.length || 0} sự kiện`
      );

      const btns = createElement('div', 'portal-card-actions');
      const isOpen = expandedRideIds.has(r.id);
      const toggleLogBtn = createElement('button', 'secondary', isOpen ? 'Thu gọn Event Log' : 'Xem Event Log chi tiết');
      toggleLogBtn.type = 'button';
      toggleLogBtn.onclick = () => {
        if (expandedRideIds.has(r.id)) expandedRideIds.delete(r.id);
        else expandedRideIds.add(r.id);
        renderAdminTab({ silent: true });
      };
      btns.append(toggleLogBtn);

      if (r.paymentSyncPending) {
        const syncBtn = createElement('button', 'primary compact-btn', 'Đồng bộ thanh toán treo');
        syncBtn.type = 'button';
        syncBtn.onclick = () => retryPaymentSync(r.id, syncBtn, () =>
          renderAdminTab({ forceHealth: true, syncedCode: shortCode })
        );
        btns.append(syncBtn);
      }

      rCard.append(rTop, metaLine, btns);
      if (isOpen) rCard.append(buildEventTimeline(r.events || []));
      logList.append(rCard);
    }
    logSection.append(logList);
    return logSection;
  }

  function buildAdminDriverLocation(driver, tripPosition) {
    const location = createElement('div', 'admin-driver-location');
    const label = createElement('span');
    const point = tripPosition || driver;
    const title = tripPosition ? 'Vị trí mô phỏng' : driver.isOnline ? 'Vị trí hiện tại' : 'Vị trí đã lưu';
    location.append(createElement('strong', '', title), label);
    if (!isValidPoint(point)) {
      label.textContent = 'Chưa có vị trí';
      return location;
    }

    const { lat, lng } = point;
    const coords = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    label.textContent = 'Đang tra địa chỉ…';
    lookupPlace(point, true).then(place => {
      label.textContent = place?.address || place?.label || coords;
    });
    return location;
  }

  function buildAdminDriversSection(drivers, rides = []) {
    const tripPositions = new Map();
    for (const ride of rides) {
      if (['ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(ride.status) && isValidPoint(ride.simulatedDriverPos)) {
        tripPositions.set(ride.driverId, ride.simulatedDriverPos);
      }
    }
    const countByStatus = targetStatus =>
      drivers.filter(driver => (driver.approvalStatus || 'approved') === targetStatus).length;

    const stats = createElement('div', 'portal-stats');
    for (const [label, value] of [
      ['Tổng tài xế', String(drivers.length)],
      ['Đã duyệt', String(countByStatus('approved'))],
      ['Đang Online', String(drivers.filter(d => d.isOnline).length)],
      ['Chờ duyệt', String(countByStatus('pending'))],
      ['Đã khóa', String(countByStatus('locked'))]
    ]) {
      const card = createElement('div', 'card stat-card');
      card.append(createElement('small', 'muted', label), createElement('strong', '', value));
      stats.append(card);
    }

    const driverList = createElement('div', 'portal-list');
    for (const driver of drivers) {
      const status = driver.approvalStatus || 'approved';
      const card = createElement('article', 'portal-ride-card card');

      const top = createElement('div', 'portal-ride-top');
      const title = createElement('div', '');
      title.append(
        createElement('strong', '', `${driver.name} (${driver.id})`),
        createElement('span', 'muted', ` · ${driver.vehicle} · ${driver.plate}`)
      );
      const pills = createElement('div', 'portal-pills');
      pills.append(
        createElement('span', `status-pill ap-${status}`, APPROVAL_LABELS[status] || status),
        createElement('span', driver.isOnline ? 'status-pill st-COMPLETED' : 'status-pill', driver.isOnline ? 'Online' : 'Offline')
      );
      top.append(title, pills);

      const actions = createElement('div', 'portal-card-actions admin-driver-actions');
      if (status !== 'approved') {
        const approveBtn = createElement(
          'button',
          'primary compact-btn',
          status === 'locked' ? 'Mở khóa tài xế' : 'Duyệt tài xế'
        );
        approveBtn.type = 'button';
        approveBtn.onclick = () => updateDriverStatus(driver.id, 'approved', approveBtn);
        actions.append(approveBtn);
      }
      if (status === 'pending') {
        const rejectBtn = createElement('button', 'secondary danger-btn', 'Từ chối');
        rejectBtn.type = 'button';
        rejectBtn.onclick = () => {
          const note = prompt('Nhập lý do từ chối hồ sơ tài xế:', 'Hồ sơ chưa đầy đủ thông tin');
          if (note === null) return;
          updateDriverStatus(driver.id, 'rejected', rejectBtn, note.trim());
        };
        actions.append(rejectBtn);
      }
      if (status !== 'locked') {
        const lockBtn = createElement('button', 'secondary danger-btn', 'Khóa tài xế');
        lockBtn.type = 'button';
        lockBtn.onclick = () => updateDriverStatus(driver.id, 'locked', lockBtn);
        actions.append(lockBtn);
      }

      card.append(top, buildAdminDriverLocation(driver, tripPositions.get(driver.id)));
      if (driver.note) card.append(createElement('p', 'portal-notice', `Ghi chú: ${driver.note}`));
      card.append(actions);
      driverList.append(card);
    }

    return [stats, driverList];
  }

  async function renderAdminTab({ silent = false, forceHealth = false, syncedCode = '' } = {}) {
    const canRender = beginRender('admin');
    const panel = getById('tabAdmin');
    if (!currentUser || currentUser.role !== 'admin') {
      panel.replaceChildren();
      return;
    }

    const wrap = createElement('div', 'portal-wrap');
    const head = createElement('div', 'portal-head');
    const titleBox = createElement('div', '');
    titleBox.append(
      createElement('h2', '', 'Quản trị và Giám sát Hệ thống Microservices'),
      createElement('p', 'muted', 'Giám sát sức khỏe 4 dịch vụ (10s/lần), Event Log phân tán theo x-request-id và quản lý tài xế.')
    );
    const refreshBtn = createElement('button', 'secondary', 'Làm mới ngay');
    refreshBtn.type = 'button';
    refreshBtn.onclick = () => renderAdminTab({ forceHealth: true });
    head.append(titleBox, refreshBtn);

    if (!silent) {
      wrap.append(head, createElement('p', 'muted', 'Đang tải dữ liệu hệ thống…'));
      panel.replaceChildren(wrap);
    }

    try {
      // Một dịch vụ ngừng vẫn cần hiển thị health và những phần còn hoạt động.
      const [health, drivers, rides] = await Promise.allSettled([
        fetchAdminHealthIfDue(forceHealth || !silent),
        callPortalApi('drivers?includeAll=1'),
        callPortalApi('admin/rides')
      ]);

      if (!canRender()) return;
      const healthSection = buildAdminHealthSection(health.value);
      const logSection = rides.status === 'fulfilled'
        ? buildAdminEventLogSection(rides.value)
        : createElement('p', 'feedback-error', 'Chưa tải được nhật ký chuyến đi.');
      const driverSections = drivers.status === 'fulfilled'
        ? buildAdminDriversSection(drivers.value, rides.value)
        : [createElement('p', 'feedback-error', 'Chưa tải được danh sách tài xế.')];
      wrap.replaceChildren(head, healthSection);
      if (syncedCode) {
        const notice = createElement('p', 'portal-notice', `Đã đồng bộ thanh toán chuyến #${syncedCode}.`);
        notice.setAttribute('role', 'status');
        wrap.append(notice);
      }
      wrap.append(logSection, ...driverSections);
      panel.replaceChildren(wrap);
    } catch (err) {
      if (!silent && canRender()) {
        wrap.replaceChildren(head, createElement('p', 'feedback-error', err.message));
        panel.replaceChildren(wrap);
      }
    }
  }

  async function updateDriverStatus(driverId, approvalStatus, btn, note = '') {
    btn.disabled = true;
    try {
      const body = { approvalStatus };
      if (note) body.note = note;
      await callPortalApi(`drivers/${encodeURIComponent(driverId)}/status`, {
        method: 'PATCH',
        body
      });
      await renderAdminTab({ silent: true });
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  }

  function renderActiveTab(options) {
    if (activeTab === 'history') renderHistoryTab(options);
    else if (activeTab === 'driver') renderDriverTab(options);
    else if (activeTab === 'admin') renderAdminTab(options);
  }

  // ==================== 9. AUTO-POLLING VÀ KHỞI TẠO ====================

  function startPortalAutoPolling() {
    let adminTicks = 0;
    setInterval(() => {
      if (document.hidden) return;
      if (!getById('authModal')?.hidden) return;
      const activeEl = document.activeElement;
      if (activeEl && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return;

      if (activeTab === 'history' && currentUser) {
        renderHistoryTab({ silent: true });
      } else if (activeTab === 'driver' && currentUser) {
        renderDriverTab({ silent: true });
      } else if (activeTab === 'admin' && currentUser?.role === 'admin') {
        adminTicks++;
        if (adminTicks % 2 === 0) {
          renderAdminTab({ silent: true, forceHealth: adminTicks % 3 === 0 });
        }
      }
    }, 3000);
  }

  function initPortal() {
    window.addEventListener('cloudride:session-expired', expireSession);
    window.addEventListener('pagehide', closeDriverTab);
    window.addEventListener('pageshow', openDriverTab);
    window.addEventListener('online', () => {
      if (driverTab) sendPresence(driverTab, true);
    });
    getById('authTrigger').onclick = () => openAuthModal('login');
    getById('authClose').onclick = closeAuthModal;

    window.addEventListener('cloudride:require-login', event => {
      openAuthModal('login');
      const fb = getById('authFeedback');
      const msg = event?.detail?.message;
      if (fb && msg) {
        fb.textContent = msg;
        fb.hidden = false;
      }
      getById('authPhone')?.focus();
    });

    window.addEventListener('cloudride:tab-shown', event => {
      if (event?.detail === 'driver' && driverMap) {
        requestAnimationFrame(() =>
          setTimeout(() => {
            if (driverMap) {
              driverMap.invalidateSize();
              if (lastDriverPin) driverMap.setView(lastDriverPin, 15, { animate: false });
            }
          }, 60)
        );
      }
    });
    getById('authModeLogin').onclick = () => setAuthMode('login');
    getById('authModeRegister').onclick = () => setAuthMode('register');
    getById('authRole').onchange = toggleDriverFields;
    getById('logoutBtn').onclick = () => {
      saveToken('');
      applySession(null, null, { autoSwitchRoleTab: true });
    };

    getById('authModal').onclick = event => {
      if (event.target === getById('authModal')) closeAuthModal();
    };

    getById('authForm').onsubmit = async event => {
      event.preventDefault();
      const fb = getById('authFeedback');
      fb.hidden = true;
      const submitBtn = getById('authSubmitBtn');
      submitBtn.disabled = true;

      try {
        const phone = getById('authPhone').value.trim();
        const password = getById('authPassword').value;
        if (authMode === 'login') {
          const data = await callPortalApi('auth/login', {
            method: 'POST',
            body: { phone, password }
          });
          saveToken(data.token);
          applySession(data.user, data.driver || null, { autoSwitchRoleTab: true });
        } else {
          const cleaned = phone.replace(/[\s.-]+/g, '');
          const normalizedPhone = cleaned.startsWith('+84') && cleaned.length >= 12
            ? '0' + cleaned.slice(3)
            : cleaned.startsWith('84') && cleaned.length === 11
              ? '0' + cleaned.slice(2)
              : cleaned;
          if (!/^0[35789]\d{8}$/.test(normalizedPhone)) {
            throw new Error('Số điện thoại không hợp lệ (10 chữ số, đầu số 03/05/07/08/09 hoặc +84)');
          }
          const role = getById('authRole').value;
          const body = { name: getById('authName').value.trim(), phone: normalizedPhone, password, role };
          if (role === 'driver') {
            body.vehicle = getById('authVehicle').value.trim();
            body.plate = getById('authPlate').value.trim();
          }
          const data = await callPortalApi('auth/register', { method: 'POST', body });
          saveToken(data.token);
          applySession(data.user, data.driver || null, { autoSwitchRoleTab: true });
        }
        closeAuthModal();
      } catch (err) {
        fb.textContent = err.message;
        fb.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    };

    for (const btn of document.querySelectorAll('#portalTabs .tab-btn')) {
      btn.onclick = () => switchTab(btn.dataset.tab);
    }

    syncRoleTabVisibility();

    // Không khôi phục token dùng chung do phiên bản cũ lưu trên máy.
    try { localStorage.removeItem(TOKEN_KEY); } catch {}
    try {
      token = sessionStorage.getItem(TOKEN_KEY) || '';
    } catch {
      token = '';
    }
    window.__cloudrideAuthToken = token;
    if (token) {
      const session = sessionVersion;
      callPortalApi('auth/me')
        .then(data => {
          if (session === sessionVersion) applySession(data.user, data.driver || null, { autoSwitchRoleTab: true });
        })
        .catch(error => {
          if (session !== sessionVersion) return;
          if (error.status === 403 || error.status === 404) return expireSession();
          // Mất mạng hoặc dịch vụ User tạm ngừng: giữ phiên cho lần tải lại,
          // nhưng chưa cho phép xem dữ liệu khi chưa xác minh được tài khoản.
          token = '';
          applySession(null, null, { autoSwitchRoleTab: true });
          const fb = getById('authFeedback');
          fb.textContent = 'Chưa xác minh được phiên. Hãy tải lại trang để thử lại hoặc đăng nhập mới.';
          fb.hidden = false;
        });
    } else {
      applySession(null, null, { autoSwitchRoleTab: true });
    }

    startPortalAutoPolling();
  }

  initPortal();
})();
