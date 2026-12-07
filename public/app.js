const $ = id => document.getElementById(id);

const STORAGE_KEY = 'cloudride_last_ride_id';

let map = null;
let pickup = null;
let destination = null;
let pickupMarker;
let destinationMarker;
let driverMarker;
let routeLine;
let driverLine;
let mode = 'pickup';
let quoteRequest = 0;
let activeRideId = null;

const money = n => new Intl.NumberFormat('vi-VN').format(n) + ' ₫';
const rideStatusLabels = {
  driver_assigned: 'Đã gán tài xế'
};
const paymentStatusLabels = {
  pay_on_arrival: 'Trả tiền mặt khi hoàn thành',
  paid: 'Đã thanh toán giả lập'
};

function showMessage(text, isInfo = false) {
  const el = $('message');
  el.textContent = text || '';
  el.classList.toggle('info', Boolean(text && isInfo));
}

async function api(path, body) {
  let r;
  try {
    r = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw Error('Không kết nối được tới máy chủ. Vui lòng thử lại.');
  }

  let data = {};
  try {
    data = await r.json();
  } catch {
    throw Error('Máy chủ phản hồi không hợp lệ (HTTP ' + r.status + ').');
  }

  if (!r.ok) throw Error(data.error || 'Có lỗi xảy ra');
  return data;
}

async function checkSystemHealth() {
  const badge = $('systemBadge');
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    const total = Object.keys(data.services || {}).length;
    const ready = Object.values(data.services || {}).filter(s => s === 'ok').length;
    if (res.ok && data.status === 'ok') {
      badge.textContent = `● Hệ thống sẵn sàng (${ready}/${total} dịch vụ)`;
      badge.classList.remove('degraded');
    } else {
      badge.textContent = `● Dịch vụ hạn chế (${ready}/${total})`;
      badge.classList.add('degraded');
    }
  } catch {
    badge.textContent = '● Mất kết nối hệ thống';
    badge.classList.add('degraded');
  }
}

function setMode(m) {
  mode = m;
  $('choosePickup').classList.toggle('active', m === 'pickup');
  $('chooseDestination').classList.toggle('active', m === 'destination');
}

function drawMarker(existing, latlng, color, label) {
  if (existing && map) map.removeLayer(existing);
  return L.circleMarker(latlng, {
    radius: 9,
    color: '#fff',
    weight: 3,
    fillColor: color,
    fillOpacity: 1
  })
    .addTo(map)
    .bindTooltip(label);
}

function setPoint(p) {
  if (!map) return;
  showMessage('');
  const latlng = [p.lat, p.lng];

  if (mode === 'pickup') {
    pickup = p;
    pickupMarker = drawMarker(pickupMarker, latlng, '#16a779', 'Điểm đón');
    $('pickupLabel').textContent = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
    setMode('destination');
  } else {
    destination = p;
    destinationMarker = drawMarker(destinationMarker, latlng, '#f2a33a', 'Điểm đến');
    $('destinationLabel').textContent = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
  }

  if (pickup && destination) {
    if (routeLine) map.removeLayer(routeLine);
    routeLine = L.polyline(
      [
        [pickup.lat, pickup.lng],
        [destination.lat, destination.lng]
      ],
      { color: '#159a70', dashArray: '7 8' }
    ).addTo(map);

    if (pickup.lat === destination.lat && pickup.lng === destination.lng) {
      $('distance').textContent = '— km';
      $('fare').textContent = '— ₫';
      showMessage('Điểm đón và điểm đến không được trùng nhau.');
      return;
    }

    $('distance').textContent = 'Đang tính...';
    $('fare').textContent = 'Đang tính...';
    const request = ++quoteRequest;
    api('quote', { pickup, destination })
      .then(q => {
        if (request === quoteRequest) {
          $('distance').textContent = q.distanceKm + ' km';
          $('fare').textContent = money(q.fare);
        }
      })
      .catch(e => {
        if (request === quoteRequest) {
          $('distance').textContent = '— km';
          $('fare').textContent = '— ₫';
          showMessage(e.message);
        }
      });
  }
}

function renderRide(ride, refreshedAt) {
  activeRideId = ride.id;
  try {
    localStorage.setItem(STORAGE_KEY, ride.id);
  } catch {
    // ignore storage errors
  }

  if (map) {
    if (!pickup) {
      pickup = ride.pickup;
      pickupMarker = drawMarker(pickupMarker, [pickup.lat, pickup.lng], '#16a779', 'Điểm đón');
      $('pickupLabel').textContent = `${pickup.lat.toFixed(5)}, ${pickup.lng.toFixed(5)}`;
    }
    if (!destination) {
      destination = ride.destination;
      destinationMarker = drawMarker(destinationMarker, [destination.lat, destination.lng], '#f2a33a', 'Điểm đến');
      $('destinationLabel').textContent = `${destination.lat.toFixed(5)}, ${destination.lng.toFixed(5)}`;
    }
    if (!routeLine) {
      routeLine = L.polyline(
        [
          [ride.pickup.lat, ride.pickup.lng],
          [ride.destination.lat, ride.destination.lng]
        ],
        { color: '#159a70', dashArray: '7 8' }
      ).addTo(map);
    }

    $('distance').textContent = ride.distanceKm + ' km';
    $('fare').textContent = money(ride.fare);

    if (driverMarker) map.removeLayer(driverMarker);
    driverMarker = drawMarker(
      driverMarker,
      [ride.driver.lat, ride.driver.lng],
      '#527eea',
      'Tài xế: ' + ride.driver.name
    ).bindPopup('Tài xế: ' + ride.driver.name);

    if (driverLine) map.removeLayer(driverLine);
    driverLine = L.polyline(
      [
        [ride.driver.lat, ride.driver.lng],
        [ride.pickup.lat, ride.pickup.lng]
      ],
      { color: '#527eea', weight: 2, dashArray: '4 6' }
    ).addTo(map);

    map.fitBounds(
      [
        [ride.pickup.lat, ride.pickup.lng],
        [ride.destination.lat, ride.destination.lng],
        [ride.driver.lat, ride.driver.lng]
      ],
      { padding: [35, 35] }
    );
  }

  const panel = $('ride');
  panel.hidden = false;
  panel.replaceChildren();

  const header = document.createElement('div');
  header.className = 'ride-header';
  const title = document.createElement('strong');
  title.textContent = '✓ Đã đặt chuyến thành công';
  const pill = document.createElement('span');
  pill.className = 'status-pill';
  pill.textContent = rideStatusLabels[ride.status] || ride.status;
  header.append(title, pill);

  const driverLineText = document.createElement('div');
  driverLineText.textContent = `Tài xế: ${ride.driver.name} · ${ride.driver.vehicle} · ${ride.driver.plate}`;

  const fareLineText = document.createElement('div');
  fareLineText.textContent = `Mã chuyến: ${ride.id.slice(0, 8)} · ${ride.distanceKm} km · ${money(ride.fare)}`;

  const paymentLineText = document.createElement('div');
  const paymentText = paymentStatusLabels[ride.payment?.status] || ride.payment?.status || '';
  paymentLineText.textContent =
    `Thanh toán: ${paymentText}` + (refreshedAt ? ` (cập nhật lúc ${refreshedAt})` : '');

  const actions = document.createElement('div');
  actions.className = 'ride-actions';

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'secondary';
  refreshBtn.textContent = 'Kiểm tra lại trạng thái';
  refreshBtn.onclick = async () => {
    refreshBtn.disabled = true;
    showMessage('');
    try {
      const latest = await api('rides/' + encodeURIComponent(activeRideId));
      const now = new Date().toLocaleTimeString('vi-VN');
      renderRide(latest, now);
    } catch (e) {
      showMessage(e.message);
    } finally {
      refreshBtn.disabled = false;
    }
  };

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'secondary';
  resetBtn.textContent = 'Đặt chuyến mới';
  resetBtn.onclick = resetBooking;

  actions.append(refreshBtn, resetBtn);
  panel.append(header, driverLineText, fareLineText, paymentLineText, actions);
}

function resetBooking() {
  pickup = null;
  destination = null;
  activeRideId = null;
  quoteRequest++;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  if (map) {
    if (pickupMarker) map.removeLayer(pickupMarker);
    if (destinationMarker) map.removeLayer(destinationMarker);
    if (driverMarker) map.removeLayer(driverMarker);
    if (routeLine) map.removeLayer(routeLine);
    if (driverLine) map.removeLayer(driverLine);
  }
  pickupMarker = null;
  destinationMarker = null;
  driverMarker = null;
  routeLine = null;
  driverLine = null;
  $('pickupLabel').textContent = 'Chọn điểm đón trên bản đồ';
  $('destinationLabel').textContent = 'Chọn điểm đến trên bản đồ';
  $('distance').textContent = '— km';
  $('fare').textContent = '— ₫';
  $('ride').hidden = true;
  $('ride').replaceChildren();
  showMessage('');
  setMode('pickup');
}

function initMap() {
  if (typeof window.L === 'undefined') {
    showMessage('Không tải được bản đồ OpenStreetMap (vui lòng kiểm tra kết nối Internet).');
    return;
  }
  map = L.map('map').setView([10.7769, 106.7009], 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  map.on('click', e => setPoint({ lat: e.latlng.lat, lng: e.latlng.lng }));
}

async function restoreLastRide() {
  let savedId = null;
  try {
    savedId = localStorage.getItem(STORAGE_KEY);
  } catch {
    return;
  }
  if (!savedId) return;
  try {
    const ride = await api('rides/' + encodeURIComponent(savedId));
    renderRide(ride);
  } catch {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

$('name').addEventListener('input', () => showMessage(''));
$('method').addEventListener('change', () => showMessage(''));
$('choosePickup').onclick = () => setMode('pickup');
$('chooseDestination').onclick = () => setMode('destination');
$('clearPoints').onclick = resetBooking;

$('locate').onclick = () => {
  if (!map) {
    showMessage('Bản đồ chưa sẵn sàng.');
    return;
  }
  if (!navigator.geolocation) {
    showMessage('Trình duyệt không hỗ trợ định vị');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    p => {
      setMode('pickup');
      setPoint({ lat: p.coords.latitude, lng: p.coords.longitude });
      map.setView([p.coords.latitude, p.coords.longitude], 15);
    },
    () => showMessage('Không thể lấy vị trí. Hãy chọn trực tiếp trên bản đồ.')
  );
};

$('book').onclick = async () => {
  const name = $('name').value.trim();
  showMessage('');

  if (!name) {
    showMessage('Vui lòng nhập tên của bạn.');
    $('name').focus();
    return;
  }
  if (!pickup) {
    showMessage('Vui lòng chọn điểm đón trên bản đồ.');
    setMode('pickup');
    return;
  }
  if (!destination) {
    showMessage('Vui lòng chọn điểm đến trên bản đồ.');
    setMode('destination');
    return;
  }
  if (pickup.lat === destination.lat && pickup.lng === destination.lng) {
    showMessage('Điểm đón và điểm đến không được trùng nhau.');
    setMode('destination');
    return;
  }

  $('book').disabled = true;
  $('book').textContent = 'Đang tìm tài xế...';
  try {
    const user = await api('users', { name });
    const ride = await api('rides', {
      userId: user.id,
      pickup,
      destination,
      method: $('method').value
    });
    renderRide(ride);
  } catch (e) {
    showMessage(e.message);
  } finally {
    $('book').disabled = false;
    $('book').textContent = 'Xác nhận đặt xe';
  }
};

initMap();
checkSystemHealth();
restoreLastRide();
