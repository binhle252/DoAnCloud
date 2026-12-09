/*
 * FILE NÀY LÀM GÌ?
 *   Quản lý các tính năng mở rộng trên giao diện web CloudRide:
 *     1. Đăng nhập, Đăng ký (Khách hàng hoặc Tài xế) và lưu phiên vào `localStorage`.
 *     2. Chuyển đổi qua lại các Tab: Đặt xe | Lịch sử và Giao dịch | Tài xế | Quản trị (chỉ hiện với Admin).
 *     3. Dựng nội dung động cho 3 Tab: Lịch sử chuyến, Màn hình Tài xế (kèm Nộp lại hồ sơ), Màn hình Admin.
 *     4. Tự động làm mới trạng thái mỗi 5 giây (auto-polling) để trình duyệt Khách và Tài xế tự đồng bộ nhau.
 *     5. Tự xử lý khi token hết hạn (401 -> đăng xuất và mở hộp thoại đăng nhập).
 */

(() => {
  // ==================== 1. HẰNG SỐ VÀ NHÃN HIỂN THỊ ====================

  const TOKEN_KEY = 'cloudride_auth_token_v1';
  const formatVnd = amount => new Intl.NumberFormat('vi-VN').format(amount || 0) + ' ₫';
  const formatVnDateTime = iso =>
    new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

  // Bảng dịch mã trạng thái từ Backend sang tiếng Việt dễ hiểu cho người dùng
  const ROLE_LABELS = {
    customer: 'Khách hàng',
    driver: 'Tài xế',
    admin: 'Quản trị'
  };

  const RIDE_STATUS_LABELS = {
    driver_assigned: 'Đã gán tài xế',
    in_progress: 'Đang thực hiện',
    completed: 'Hoàn thành',
    cancelled: 'Đã hủy'
  };

  const PAYMENT_LABELS = {
    pay_on_arrival: 'Chưa thanh toán',
    paid: 'Đã thanh toán',
    cancelled: 'Đã hủy thanh toán',
    refunded: 'Đã hoàn tiền giả lập'
  };

  const APPROVAL_LABELS = {
    approved: 'Đang hoạt động',
    pending: 'Chờ Admin duyệt',
    rejected: 'Bị từ chối',
    locked: 'Đã bị khóa'
  };

  // Các điểm định vị mẫu tại TP.HCM để tài xế bấm thử khi trình bày
  const LOCATION_PRESETS = [
    { name: 'Quận 1 (Nhà thờ Đức Bà)', lat: 10.7798, lng: 106.699 },
    { name: 'Quận 3 (Võ Thị Sáu)', lat: 10.786, lng: 106.683 },
    { name: 'Bình Thạnh (Hàng Xanh)', lat: 10.8012, lng: 106.7115 },
    { name: 'Quận 7 (Phú Mỹ Hưng)', lat: 10.7295, lng: 106.7217 }
  ];

  // ==================== 2. TRẠNG THÁI PHIÊN VÀ HÀM TIỆN ÍCH DOM/API ====================

  let token = '';
  let currentUser = null;
  let currentDriver = null;
  let activeTab = 'book';
  let authMode = 'login';
  let lastAutoFilledName = '';

  const getById = id => document.getElementById(id);

  // Hàm tạo nhanh 1 thẻ HTML (ví dụ: createElement('button', 'secondary', 'Làm mới'))
  function createElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // Gọi API sang Gateway, tự đính kèm Bearer Token và xử lý 401 khi phiên hết hạn
  async function callPortalApi(path, { method = 'GET', body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;

    const res = await fetch('/api/' + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && token && path !== 'auth/login') {
        saveToken('');
        applySession(null, null);
        openAuthModal('login');
        const fb = getById('authFeedback');
        if (fb) {
          fb.textContent = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
          fb.hidden = false;
        }
      }
      throw Object.assign(new Error(data.error || `Lỗi HTTP ${res.status}`), { status: res.status });
    }
    return data;
  }

  function saveToken(nextToken) {
    token = nextToken || '';
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      // Bỏ qua nếu trình duyệt chặn lưu localStorage
    }
  }

  // Chỉ hiển thị Tab "Quản trị" khi đang đăng nhập tài khoản có role === 'admin'
  function syncAdminTabVisibility() {
    const isAdmin = currentUser?.role === 'admin';
    const adminBtn =
      getById('adminTabBtn') || document.querySelector('#portalTabs .tab-btn[data-tab="admin"]');
    if (adminBtn) {
      adminBtn.hidden = !isAdmin;
    }
    if (!isAdmin && activeTab === 'admin') {
      activeTab = 'book';
      for (const btn of document.querySelectorAll('#portalTabs .tab-btn')) {
        btn.classList.toggle('active', btn.dataset.tab === 'book');
      }
      getById('tabBook').hidden = false;
      getById('tabHistory').hidden = true;
      getById('tabDriver').hidden = true;
      getById('tabAdmin').hidden = true;
      window.dispatchEvent(new CustomEvent('cloudride:tab-shown', { detail: 'book' }));
    }
  }

  // Cập nhật giao diện thanh header, chia sẻ user đang đăng nhập cho app.js và vẽ lại Tab đang mở
  function applySession(user, driver = null) {
    currentUser = user || null;
    currentDriver = driver || null;
    window.__cloudrideAuthUser = currentUser;

    const trigger = getById('authTrigger');
    const chip = getById('authUserChip');
    if (currentUser) {
      trigger.hidden = true;
      chip.hidden = false;
      getById('authUserName').textContent = currentUser.name;

      const roleBadge = getById('authRoleBadge');
      roleBadge.textContent = ROLE_LABELS[currentUser.role] || currentUser.role;
      roleBadge.className = `role-badge role-${currentUser.role}`;

      // Tự đồng bộ tên vào form Đặt xe nếu ô trống hoặc đang giữ tên tự điền từ phiên trước
      const nameInput = getById('name');
      if (nameInput && (!nameInput.value.trim() || nameInput.value === lastAutoFilledName)) {
        nameInput.value = currentUser.name;
        lastAutoFilledName = currentUser.name;
        nameInput.dispatchEvent(new Event('input'));
      }
    } else {
      trigger.hidden = false;
      chip.hidden = true;

      // Xóa tên tự điền của phiên cũ khi đăng xuất để tránh dính sang tài khoản tiếp theo
      const nameInput = getById('name');
      if (nameInput && nameInput.value === lastAutoFilledName) {
        nameInput.value = '';
        lastAutoFilledName = '';
        nameInput.dispatchEvent(new Event('input'));
      } else {
        lastAutoFilledName = '';
      }
    }

    syncAdminTabVisibility();
    renderActiveTab();
  }

  // ==================== 3. HỘP THOẠI ĐĂNG NHẬP VÀ ĐĂNG KÝ ====================

  function openAuthModal(defaultMode = 'login', defaultRole = 'customer') {
    setAuthMode(defaultMode);
    if (defaultMode === 'register') {
      getById('authRole').value = defaultRole;
      toggleDriverFields();
    }
    getById('authFeedback').hidden = true;
    getById('authModal').hidden = false;
  }

  function closeAuthModal() {
    getById('authModal').hidden = true;
  }

  function setAuthMode(mode) {
    authMode = mode;
    const isLogin = mode === 'login';
    getById('authModeLogin').classList.toggle('active', isLogin);
    getById('authModeRegister').classList.toggle('active', !isLogin);
    getById('authRegisterFields').hidden = isLogin;
    getById('authSubmitBtn').textContent = isLogin ? 'Đăng nhập' : 'Tạo tài khoản';

    const phoneLabel = getById('authPhoneLabel');
    const phoneInput = getById('authPhone');
    const passwordInput = getById('authPassword');
    if (phoneLabel) {
      phoneLabel.textContent = isLogin ? 'Số điện thoại hoặc tài khoản' : 'Số điện thoại';
    }
    if (phoneInput) {
      phoneInput.placeholder = isLogin ? 'VD: 0901000001 hoặc admin' : 'VD: 0901000001';
      phoneInput.autocomplete = isLogin ? 'username' : 'tel';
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

  // ==================== 4. CHUYỂN TAB VÀ THẺ GIAO DIỆN DÙNG CHUNG ====================

  function switchTab(tabName) {
    if (tabName === 'admin' && currentUser?.role !== 'admin') {
      tabName = 'book';
    }
    activeTab = tabName;
    for (const btn of document.querySelectorAll('#portalTabs .tab-btn')) {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    }
    getById('tabBook').hidden = tabName !== 'book';
    getById('tabHistory').hidden = tabName !== 'history';
    getById('tabDriver').hidden = tabName !== 'driver';
    getById('tabAdmin').hidden = tabName !== 'admin';
    window.dispatchEvent(new CustomEvent('cloudride:tab-shown', { detail: tabName }));
    renderActiveTab();
  }

  // Hiện hộp nhắc đăng nhập khi người dùng chưa đăng nhập hoặc chưa đủ quyền xem Tab
  function buildAuthPrompt(container, title, desc) {
    const box = createElement('div', 'portal-empty card');
    box.append(createElement('h2', '', title), createElement('p', 'muted', desc));
    const actions = createElement('div', 'portal-quick-actions');

    const openBtn = createElement('button', 'primary portal-open-auth', 'Đăng nhập / Đăng ký tài khoản');
    openBtn.type = 'button';
    openBtn.onclick = () => openAuthModal('login');
    actions.append(openBtn);
    box.append(actions);
    container.replaceChildren(box);
  }

  // Tạo 1 thẻ hiển thị thông tin chuyến đi (dùng chung cho cả Tab Lịch sử và Tab Tài xế)
  function buildRideCard(ride, { perspective, onUpdated }) {
    const card = createElement('article', 'portal-ride-card card');

    // Phần đầu thẻ: Mã chuyến, thời gian (giờ Việt Nam) và 2 nhãn trạng thái (chuyến + thanh toán)
    const top = createElement('div', 'portal-ride-top');
    const idWrap = createElement('div', '');
    idWrap.append(
      createElement('strong', '', `Mã chuyến: ${ride.id.slice(0, 8)}`),
      createElement('small', 'muted', ` · ${formatVnDateTime(ride.createdAt)}`)
    );

    const pills = createElement('div', 'portal-pills');
    const rideStatus = ride.status || 'driver_assigned';
    const statusPill = createElement(
      'span',
      `status-pill st-${rideStatus}`,
      RIDE_STATUS_LABELS[rideStatus] || rideStatus
    );

    const payStatus = ride.payment?.status || 'pay_on_arrival';
    let payText = PAYMENT_LABELS[payStatus] || payStatus;
    if (ride.payment?.method === 'demo' && payStatus === 'paid') {
      payText = 'Đã thanh toán giả lập';
    }
    const payPill = createElement('span', `status-pill pay-${payStatus}`, payText);
    pills.append(statusPill, payPill);
    top.append(idWrap, pills);

    // Phần thân thẻ: Tài xế, quãng đường, giá tiền và tọa độ đón -> đến
    const info = createElement('div', 'portal-ride-meta');
    let driverText = ride.driverId || 'Chưa rõ tài xế';
    if (ride.driver) {
      driverText = `${ride.driver.name} (${ride.driver.vehicle} · ${ride.driver.plate})`;
    }
    const methodLabel = ride.payment?.method === 'cash' ? 'Tiền mặt' : 'Trực tuyến giả lập';
    const routeText =
      `Đón: (${ride.pickup.lat.toFixed(4)}, ${ride.pickup.lng.toFixed(4)})` +
      ` → Đến: (${ride.destination.lat.toFixed(4)}, ${ride.destination.lng.toFixed(4)})`;

    info.append(
      createElement('p', '', `Tài xế: ${driverText}`),
      createElement('p', '', `Quãng đường: ${ride.distanceKm} km · Giá: ${formatVnd(ride.fare)} (${methodLabel})`),
      createElement('p', 'muted', routeText)
    );
    card.append(top, info);

    // Các nút thao tác khớp đúng vòng đời chuẩn:
    //   - Chuyến đang `driver_assigned`: tài xế được "Bắt đầu chạy" hoặc "Hủy"; khách được "Hủy".
    //   - Chuyến đang `in_progress`: tài xế chỉ được "Hoàn thành và Thu tiền" (không nhảy cóc trước đó).
    const isFinal = ['completed', 'cancelled'].includes(rideStatus);
    if (!isFinal) {
      const actions = createElement('div', 'portal-card-actions');
      if (perspective === 'driver') {
        if (rideStatus === 'driver_assigned') {
          const startBtn = createElement('button', 'secondary active', 'Bắt đầu chạy');
          startBtn.type = 'button';
          startBtn.onclick = () => updateRideStatus(ride.id, 'in_progress', startBtn, onUpdated);
          actions.append(startBtn);
        } else if (rideStatus === 'in_progress') {
          const finishLabel =
            ride.payment?.method === 'cash' ? 'Hoàn thành và Thu tiền' : 'Hoàn thành chuyến';
          const finishBtn = createElement('button', 'primary compact-btn', finishLabel);
          finishBtn.type = 'button';
          finishBtn.onclick = () => updateRideStatus(ride.id, 'completed', finishBtn, onUpdated);
          actions.append(finishBtn);
        }
      }

      if (rideStatus === 'driver_assigned' || currentUser?.role === 'admin') {
        const cancelBtn = createElement('button', 'secondary danger-btn', 'Hủy chuyến');
        cancelBtn.type = 'button';
        cancelBtn.onclick = () => updateRideStatus(ride.id, 'cancelled', cancelBtn, onUpdated);
        actions.append(cancelBtn);
      }

      if (actions.children.length) {
        card.append(actions);
      }
    }

    return card;
  }

  async function updateRideStatus(rideId, status, btn, onUpdated) {
    btn.disabled = true;
    try {
      await callPortalApi(`rides/${encodeURIComponent(rideId)}/status`, {
        method: 'PATCH',
        body: { status }
      });
      await onUpdated();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  }

  // ==================== 5. TAB LỊCH SỬ CHUYẾN ĐI VÀ GIAO DỊCH ====================

  async function renderHistoryTab({ silent = false } = {}) {
    const panel = getById('tabHistory');
    if (!currentUser) {
      return buildAuthPrompt(
        panel,
        'Lịch sử chuyến đi và Giao dịch',
        'Đăng nhập bằng tài khoản Khách hàng để xem toàn bộ chuyến đi và giao dịch thanh toán đã lưu.'
      );
    }

    const wrap = createElement('div', 'portal-wrap');
    const head = createElement('div', 'portal-head');
    const titleBox = createElement('div', '');
    titleBox.append(
      createElement('h2', '', `Lịch sử chuyến đi — ${currentUser.name}`),
      createElement('p', 'muted', 'Đồng bộ trực tiếp từ Ride Service và Payment Service (tự cập nhật mỗi 5 giây).')
    );

    const refreshBtn = createElement('button', 'secondary', 'Làm mới');
    refreshBtn.type = 'button';
    refreshBtn.onclick = () => renderHistoryTab();
    head.append(titleBox, refreshBtn);

    const listBox = createElement('div', 'portal-list');
    if (!silent) {
      listBox.append(createElement('p', 'muted', 'Đang tải lịch sử chuyến đi…'));
      wrap.append(head, listBox);
      panel.replaceChildren(wrap);
    }

    try {
      const rides = await callPortalApi('rides?userId=' + encodeURIComponent(currentUser.id));
      const completedCount = rides.filter(ride => ride.status === 'completed').length;
      const paidTotal = rides
        .filter(ride => ride.payment?.status === 'paid')
        .reduce((sum, ride) => sum + (ride.fare || 0), 0);

      // Hàng 3 thẻ thống kê nhanh: Tổng chuyến, Đã hoàn thành, Đã thanh toán
      const stats = createElement('div', 'portal-stats');
      const statItems = [
        ['Tổng chuyến', String(rides.length)],
        ['Đã hoàn thành', String(completedCount)],
        ['Đã thanh toán', formatVnd(paidTotal)]
      ];
      for (const [label, value] of statItems) {
        const statCard = createElement('div', 'card stat-card');
        statCard.append(createElement('small', 'muted', label), createElement('strong', '', value));
        stats.append(statCard);
      }

      if (!rides.length) {
        listBox.replaceChildren(
          createElement('p', 'muted', 'Chưa có chuyến nào cho tài khoản này. Sang tab “Đặt xe” để đặt chuyến đầu tiên.')
        );
      } else {
        listBox.replaceChildren(
          ...rides.map(ride => buildRideCard(ride, { perspective: 'customer', onUpdated: renderHistoryTab }))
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

  // ==================== 6. TAB TÀI XẾ: VỊ TRÍ, NỘP LẠI HỒ SƠ VÀ CHUYẾN ====================

  // Dựng thẻ cho phép tài xế cập nhật tọa độ hoặc nộp lại hồ sơ nếu bị từ chối
  function buildDriverLocationCard(driver, status) {
    const locCard = createElement('div', 'card portal-subcard');
    locCard.append(createElement('h3', '', 'Cập nhật vị trí tài xế (Định vị mô phỏng)'));

    const canEdit = status === 'approved' || currentUser.role === 'admin';
    const presetRow = createElement('div', 'portal-quick-actions');

    for (const preset of LOCATION_PRESETS) {
      const presetBtn = createElement('button', 'secondary', preset.name);
      presetBtn.type = 'button';
      presetBtn.disabled = !canEdit;
      presetBtn.onclick = async () => {
        presetBtn.disabled = true;
        try {
          await callPortalApi(`drivers/${encodeURIComponent(driver.id)}/location`, {
            method: 'PATCH',
            body: { lat: preset.lat, lng: preset.lng }
          });
          await renderDriverTab();
        } catch (err) {
          alert(err.message);
          presetBtn.disabled = false;
        }
      };
      presetRow.append(presetBtn);
    }

    const customRow = createElement('div', 'portal-loc-form');
    const latInput = createElement('input', '');
    latInput.type = 'number';
    latInput.step = '0.0001';
    latInput.value = String(driver.lat);
    latInput.setAttribute('aria-label', 'Vĩ độ tài xế');

    const lngInput = createElement('input', '');
    lngInput.type = 'number';
    lngInput.step = '0.0001';
    lngInput.value = String(driver.lng);
    lngInput.setAttribute('aria-label', 'Kinh độ tài xế');

    const saveLocBtn = createElement('button', 'primary compact-btn', 'Lưu tọa độ');
    saveLocBtn.type = 'button';
    saveLocBtn.disabled = !canEdit;
    saveLocBtn.onclick = async () => {
      saveLocBtn.disabled = true;
      try {
        await callPortalApi(`drivers/${encodeURIComponent(driver.id)}/location`, {
          method: 'PATCH',
          body: { lat: Number(latInput.value), lng: Number(lngInput.value) }
        });
        await renderDriverTab();
      } catch (err) {
        alert(err.message);
        saveLocBtn.disabled = false;
      }
    };

    customRow.append(latInput, lngInput, saveLocBtn);
    locCard.append(presetRow, customRow);

    if (status !== 'approved') {
      const statusText = APPROVAL_LABELS[status] || status;
      const reasonText = driver.note ? ` Lý do: ${driver.note}.` : '';
      locCard.append(
        createElement(
          'p',
          'feedback-error',
          `Tài xế đang ở trạng thái “${statusText}” nên chưa được nhận chuyến hoặc cập nhật vị trí.${reasonText}`
        )
      );

      // Nếu bị Admin từ chối (`rejected`), cho phép tài xế sửa thông tin xe/biển số và nộp lại
      if (status === 'rejected' && currentUser.driverId === driver.id) {
        const resubmitForm = createElement('div', 'portal-resubmit-form');
        const vehicleInput = createElement('input', '');
        vehicleInput.value = driver.vehicle || '';
        vehicleInput.placeholder = 'Tên phương tiện';
        vehicleInput.setAttribute('aria-label', 'Phương tiện nộp lại');

        const plateInput = createElement('input', '');
        plateInput.value = driver.plate || '';
        plateInput.placeholder = 'Biển số xe';
        plateInput.setAttribute('aria-label', 'Biển số nộp lại');

        const resubmitBtn = createElement('button', 'primary compact-btn', 'Nộp lại hồ sơ');
        resubmitBtn.type = 'button';
        resubmitBtn.onclick = async () => {
          resubmitBtn.disabled = true;
          try {
            await callPortalApi(`drivers/${encodeURIComponent(driver.id)}/resubmit`, {
              method: 'POST',
              body: {
                vehicle: vehicleInput.value.trim(),
                plate: plateInput.value.trim()
              }
            });
            await renderDriverTab();
          } catch (err) {
            alert(err.message);
            resubmitBtn.disabled = false;
          }
        };
        resubmitForm.append(vehicleInput, plateInput, resubmitBtn);
        locCard.append(resubmitForm);
      }
    }
    return locCard;
  }

  async function renderDriverTab({ silent = false } = {}) {
    const panel = getById('tabDriver');
    if (!currentUser || !['driver', 'admin'].includes(currentUser.role)) {
      return buildAuthPrompt(
        panel,
        'Màn hình Tài xế — Nhận chuyến và Định vị',
        'Đăng nhập bằng tài khoản Tài xế (hoặc đăng ký tài xế mới) để nhận chuyến, cập nhật trạng thái hoàn thành và vị trí.'
      );
    }

    const wrap = createElement('div', 'portal-wrap');
    const targetDriverId = currentUser.driverId || 'd1';
    if (!silent) {
      wrap.append(createElement('p', 'muted', 'Đang tải hồ sơ tài xế…'));
      panel.replaceChildren(wrap);
    }

    try {
      const driver = await callPortalApi('drivers/' + encodeURIComponent(targetDriverId));
      currentDriver = driver;
      const status = driver.approvalStatus || 'approved';

      // Thẻ hồ sơ tài xế + trạng thái duyệt
      const head = createElement('div', 'portal-head card driver-hero');
      const info = createElement('div', '');
      info.append(
        createElement('h2', '', `${driver.name} (${driver.id})`),
        createElement('p', 'muted', `${driver.vehicle} · Biển số: ${driver.plate}`),
        createElement('p', 'muted', `Tọa độ hiện tại: ${driver.lat.toFixed(5)}, ${driver.lng.toFixed(5)}`)
      );
      const pill = createElement('span', `status-pill ap-${status}`, APPROVAL_LABELS[status] || status);
      head.append(info, pill);

      const locCard = buildDriverLocationCard(driver, status);

      // Danh sách các chuyến xe được gán cho tài xế này
      const ridesHead = createElement('div', 'portal-head');
      ridesHead.append(createElement('h3', '', `Chuyến xe được gán cho ${driver.name}`));
      const refreshBtn = createElement('button', 'secondary', 'Làm mới');
      refreshBtn.type = 'button';
      refreshBtn.onclick = () => renderDriverTab();
      ridesHead.append(refreshBtn);

      const rides = await callPortalApi('rides?driverId=' + encodeURIComponent(driver.id));
      const ridesBox = createElement('div', 'portal-list');
      if (!rides.length) {
        ridesBox.append(createElement('p', 'muted', 'Hiện chưa có chuyến nào gán cho tài xế này.'));
      } else {
        ridesBox.append(
          ...rides.map(ride => buildRideCard(ride, { perspective: 'driver', onUpdated: renderDriverTab }))
        );
      }

      wrap.replaceChildren(head, locCard, ridesHead, ridesBox);
      panel.replaceChildren(wrap);
    } catch (err) {
      if (!silent) {
        wrap.replaceChildren(createElement('p', 'feedback-error', err.message));
      }
    }
  }

  // ==================== 7. TAB QUẢN TRỊ ADMIN (DUYỆT, TỪ CHỐI VÀ KHÓA TÀI XẾ) ====================

  async function renderAdminTab({ silent = false } = {}) {
    const panel = getById('tabAdmin');
    if (!currentUser || currentUser.role !== 'admin') {
      return buildAuthPrompt(
        panel,
        'Quản trị Admin — Duyệt và Khóa tài xế',
        'Chỉ tài khoản Admin mới có quyền xem toàn bộ danh sách tài xế, duyệt hồ sơ chờ duyệt và khóa/mở khóa tài xế.'
      );
    }

    const wrap = createElement('div', 'portal-wrap');
    const head = createElement('div', 'portal-head');
    const titleBox = createElement('div', '');
    titleBox.append(
      createElement('h2', '', 'Quản trị tài xế (Driver Service RBAC)'),
      createElement('p', 'muted', 'Duyệt, từ chối hồ sơ mới và khóa/mở khóa tài xế vi phạm.')
    );

    const refreshBtn = createElement('button', 'secondary', 'Làm mới');
    refreshBtn.type = 'button';
    refreshBtn.onclick = () => renderAdminTab();
    head.append(titleBox, refreshBtn);

    const listBox = createElement('div', 'portal-list');
    if (!silent) {
      listBox.append(createElement('p', 'muted', 'Đang tải danh sách tài xế…'));
      wrap.append(head, listBox);
      panel.replaceChildren(wrap);
    }

    try {
      const drivers = await callPortalApi('drivers?includeAll=1');
      const countByStatus = targetStatus =>
        drivers.filter(driver => (driver.approvalStatus || 'approved') === targetStatus).length;

      const stats = createElement('div', 'portal-stats');
      const statItems = [
        ['Tổng tài xế', String(drivers.length)],
        ['Đang hoạt động', String(countByStatus('approved'))],
        ['Chờ duyệt', String(countByStatus('pending'))],
        ['Bị từ chối', String(countByStatus('rejected'))],
        ['Đã khóa', String(countByStatus('locked'))]
      ];
      for (const [label, value] of statItems) {
        const card = createElement('div', 'card stat-card');
        card.append(createElement('small', 'muted', label), createElement('strong', '', value));
        stats.append(card);
      }

      const cards = drivers.map(driver => {
        const status = driver.approvalStatus || 'approved';
        const card = createElement('article', 'portal-ride-card card');

        const top = createElement('div', 'portal-ride-top');
        const title = createElement('div', '');
        title.append(
          createElement('strong', '', `${driver.name} (${driver.id})`),
          createElement('span', 'muted', ` · ${driver.vehicle} · ${driver.plate}`)
        );
        const pill = createElement('span', `status-pill ap-${status}`, APPROVAL_LABELS[status] || status);
        top.append(title, pill);

        const coords = createElement('p', 'muted', `Tọa độ: ${driver.lat.toFixed(5)}, ${driver.lng.toFixed(5)}`);
        const actions = createElement('div', 'portal-card-actions');
        if (status !== 'approved') {
          let btnText = 'Mở khóa tài xế';
          if (status === 'pending' || status === 'rejected') btnText = 'Duyệt tài xế';
          const approveBtn = createElement('button', 'primary compact-btn', btnText);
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

        card.append(top, coords);
        if (driver.note) {
          card.append(createElement('p', 'portal-notice', `Ghi chú: ${driver.note}`));
        }
        card.append(actions);
        return card;
      });

      listBox.replaceChildren(...cards);
      wrap.replaceChildren(head, stats, listBox);
      panel.replaceChildren(wrap);
    } catch (err) {
      if (!silent) {
        listBox.replaceChildren(createElement('p', 'feedback-error', err.message));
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
      await renderAdminTab();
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

  // ==================== 8. ĐỒNG BỘ SỰ KIỆN, AUTO-POLLING VÀ KHỞI TẠO ====================

  // Đồng bộ trạng thái chuyến mới nhất sang thẻ biên nhận ở Tab Đặt xe
  window.addEventListener('cloudride:ride-updated', event => {
    const ride = event.detail;
    if (!ride) return;

    const statusEl = getById('rideStatus');
    const headingEl = getById('rideHeading');
    const payStatusEl = getById('ridePaymentStatus');
    const payNoteEl = getById('ridePaymentNote');

    if (statusEl && ride.status !== 'driver_assigned') {
      statusEl.textContent = RIDE_STATUS_LABELS[ride.status] || ride.status;
    }
    if (headingEl) {
      if (ride.status === 'in_progress') headingEl.textContent = 'Chuyến đi đang thực hiện';
      else if (ride.status === 'completed') headingEl.textContent = 'Chuyến đi đã hoàn thành';
      else if (ride.status === 'cancelled') headingEl.textContent = 'Chuyến đi đã hủy';
    }

    if (payStatusEl && ride.payment) {
      if (ride.payment.status === 'paid' && ride.payment.method === 'cash') {
        payStatusEl.textContent = 'Đã thanh toán tiền mặt';
        payStatusEl.classList.add('paid');
        if (payNoteEl) payNoteEl.textContent = 'Tài xế đã xác nhận thu tiền mặt khi hoàn thành chuyến.';
      } else if (ride.payment.status === 'refunded') {
        payStatusEl.textContent = PAYMENT_LABELS.refunded;
        payStatusEl.classList.remove('paid');
        if (payNoteEl) payNoteEl.textContent = 'Chuyến đi đã hủy; giao dịch giả lập được hoàn lại.';
      } else if (ride.payment.status === 'cancelled') {
        payStatusEl.textContent = PAYMENT_LABELS.cancelled;
        payStatusEl.classList.remove('paid');
        if (payNoteEl) payNoteEl.textContent = 'Chuyến đi đã hủy trước khi thanh toán.';
      }
    }
  });

  // Tự động làm mới mỗi 5 giây để hai trình duyệt (Khách và Tài xế) cập nhật trạng thái cho nhau
  function startAutoPolling() {
    setInterval(() => {
      if (document.hidden) return;
      const modalOpen = !getById('authModal')?.hidden;
      if (modalOpen) return;

      const activeEl = document.activeElement;
      const isEditingInput =
        activeEl && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName);

      if (activeTab === 'book') {
        const ridePanel = getById('ride');
        const headingText = getById('rideHeading')?.textContent || '';
        const isFinished =
          headingText.includes('hoàn thành') || headingText.includes('đã hủy');
        if (ridePanel && !ridePanel.hidden && !isFinished) {
          const refreshBtn = getById('refreshRide');
          if (refreshBtn && !refreshBtn.disabled) refreshBtn.click();
        }
        return;
      }

      if (isEditingInput) return;
      if (activeTab === 'history' && currentUser) renderHistoryTab({ silent: true });
      else if (activeTab === 'driver' && currentUser) renderDriverTab({ silent: true });
      else if (activeTab === 'admin' && currentUser?.role === 'admin') renderAdminTab({ silent: true });
    }, 5000);
  }

  function initPortal() {
    getById('authTrigger').onclick = () => openAuthModal('login');
    getById('authClose').onclick = closeAuthModal;
    getById('authModeLogin').onclick = () => setAuthMode('login');
    getById('authModeRegister').onclick = () => setAuthMode('register');
    getById('authRole').onchange = toggleDriverFields;
    getById('logoutBtn').onclick = () => {
      saveToken('');
      applySession(null, null);
    };

    // Đóng hộp thoại khi bấm ra ngoài nền mờ
    getById('authModal').onclick = event => {
      if (event.target === getById('authModal')) closeAuthModal();
    };

    // Xử lý submit form Đăng nhập hoặc Đăng ký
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
          applySession(data.user, data.driver || null);
        } else {
          const role = getById('authRole').value;
          const body = { name: getById('authName').value.trim(), phone, password, role };
          if (role === 'driver') {
            body.vehicle = getById('authVehicle').value.trim();
            body.plate = getById('authPlate').value.trim();
          }
          const data = await callPortalApi('auth/register', { method: 'POST', body });
          saveToken(data.token);
          applySession(data.user, data.driver || null);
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

    syncAdminTabVisibility();

    // Tự động khôi phục phiên đăng nhập nếu trong trình duyệt còn lưu token hợp lệ
    try {
      token = localStorage.getItem(TOKEN_KEY) || '';
    } catch {
      token = '';
    }
    if (token) {
      callPortalApi('auth/me')
        .then(data => applySession(data.user, data.driver || null))
        .catch(() => {
          saveToken('');
          applySession(null, null);
        });
    }

    startAutoPolling();
  }

  initPortal();
})();
