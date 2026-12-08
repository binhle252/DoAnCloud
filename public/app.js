const $ = id => document.getElementById(id);
let map = null;
try {
  if (typeof L !== 'undefined') {
    map = L.map('map').setView([10.7769, 106.7009], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
  }
} catch { map = null; }
if (!map) {
  $('mapStatus').hidden = false;
  $('mapStatus').textContent = 'Không tải được bản đồ. Bạn vẫn có thể nhập và chọn hai địa điểm từ gợi ý để đặt xe.';
}
const STORAGE_KEY = 'cloudride_last_ride_id';
const TRIP_STORAGE_KEY = 'cloudride_last_trip_v1';
const API_TIMEOUT_MS = 20000;
let rideVersion = 0;
let activeRide = null;
let restoreController = null;
let refreshController = null;
let refreshingRide = false;
let driverLine = null;

let pickup = null;
let destination = null;
let pickupMarker, destinationMarker, driverMarker, line;
let mode = 'pickup';
let quoteRequest = 0;
let quoteController = null;
let quoteState = 'idle';
let booking = false;
let bookingFailed = false;
let bookingComplete = false;
let messageSource = '';
let locationRequest = 0;
const placeSearches = {
  pickup: { request: 0, resultVersion: 0, query: '', bias: '', controller: null, busy: false, timer: null, items: [], activeIndex: -1,
    composing: false, button: 'searchPickup', caption: 'điểm đón' },
  destination: { request: 0, resultVersion: 0, query: '', bias: '', controller: null, busy: false, timer: null, items: [], activeIndex: -1,
    composing: false, button: 'searchDestination', caption: 'điểm đến' }
};
const suggestionCache = new Map();
const suggestionCacheStorageKey = 'cloudride-place-suggestions-v1';
const searchTextKey = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const matchTextKey = text => searchTextKey(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
function matchesSuggestion(label, query) {
  const words = matchTextKey(label).match(/[\p{L}\p{N}]+/gu) || [];
  const wanted = matchTextKey(query).match(/[\p{L}\p{N}]+/gu) || [];
  let index = 0;
  return wanted.length > 0 && wanted.every(word => {
    while (index < words.length && !words[index].startsWith(word)) index++;
    return index++ < words.length;
  });
}
const validSuggestion = result => result && typeof result.label === 'string' && typeof result.name === 'string' &&
  Number.isFinite(result.lat) && Number.isFinite(result.lng) && Math.abs(result.lat) <= 90 && Math.abs(result.lng) <= 180;
try {
  const entries = JSON.parse(sessionStorage.getItem(suggestionCacheStorageKey) || '[]');
  if (Array.isArray(entries)) for (const entry of entries.slice(-50)) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [key, value] = entry;
    if (typeof key === 'string' && typeof value?.bias === 'string' && Number.isFinite(value.time) &&
        Date.now() - value.time < 5 * 60 * 1000 && Array.isArray(value.results) && value.results.every(validSuggestion)) {
      suggestionCache.set(key, value);
    }
  }
} catch { /* Search remains available when browser storage is disabled. */ }
function searchBiasKey(kind) {
  const bias = kind === 'pickup' ? destination : pickup;
  return bias ? `${bias.lat.toFixed(3)},${bias.lng.toFixed(3)}` : 'default';
}

function rememberSuggestions(query, bias, results) {
  const key = JSON.stringify([searchTextKey(query), bias]);
  suggestionCache.delete(key);
  suggestionCache.set(key, { bias, results, time: Date.now() });
  if (suggestionCache.size > 50) suggestionCache.delete(suggestionCache.keys().next().value);
  try { sessionStorage.setItem(suggestionCacheStorageKey, JSON.stringify([...suggestionCache])); } catch { /* Optional cache. */ }
}

function cachedSuggestions(query, bias) {
  for (const [key, entry] of suggestionCache) {
    if (Date.now() - entry.time >= 5 * 60 * 1000) suggestionCache.delete(key);
  }
  const exact = suggestionCache.get(JSON.stringify([searchTextKey(query), bias]));
  if (exact) return { exact: true, results: exact.results };
  const seen = new Set();
  const results = [];
  for (const entry of [...suggestionCache.values()].reverse()) {
    if (entry.bias !== bias) continue;
    for (const result of entry.results) {
      const key = `${result.lat},${result.lng},${result.label}`;
      if (seen.has(key) || !matchesSuggestion(result.label, query)) continue;
      seen.add(key);
      results.push(result);
      if (results.length === 5) return { exact: false, results };
    }
  }
  return { exact: false, results };
}
const pointDetails = {
  pickup: { request: 0, controller: null, label: '', marker: null, resolving: false },
  destination: { request: 0, controller: null, label: '', marker: null, resolving: false }
};
let activeTrip = null;
let displayedRoute = null;

const money = n => new Intl.NumberFormat('vi-VN').format(n) + ' ₫';
const apiError = (kind, message, status = 0) => Object.assign(new Error(message), { kind, status });
const api = async (path, body, { signal, timeoutMs = 0, allowHttpError = false } = {}) => {
  const controller = timeoutMs ? new AbortController() : null;
  let timedOut = false;
  const onAbort = () => controller?.abort(signal.reason);
  if (controller && signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeoutMs ? setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs) : null;
  try {
    const r = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller?.signal || signal
    });
    let data;
    try { data = await r.json(); }
    catch { throw apiError(r.ok ? 'response' : 'http', 'Phản hồi dịch vụ chưa hợp lệ.', r.status); }
    if (timedOut) throw apiError('timeout', 'Dịch vụ phản hồi quá lâu. Vui lòng thử lại.');
    if (!r.ok && !allowHttpError) throw apiError('http', typeof data?.error === 'string' ? data.error : 'Dịch vụ chưa sẵn sàng.', r.status);
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timedOut) throw apiError('timeout', 'Dịch vụ phản hồi quá lâu. Vui lòng thử lại.');
    if (error.kind) throw error;
    throw apiError('network', 'Không kết nối được dịch vụ. Hãy kiểm tra mạng rồi thử lại.');
  } finally {
    clearTimeout(timer);
    if (controller && signal) signal.removeEventListener('abort', onAbort);
  }
};

function showMessage(text = '', source = '') {
  messageSource = source;
  $('message').textContent = text;
  $('message').hidden = !text;
}

function quoteErrorMessage(error) {
  if (error.kind === 'response') return 'Dữ liệu báo giá không hợp lệ. Bấm “Tính lại giá” để thử lại.';
  if (error.kind === 'timeout') return 'Dịch vụ tính giá phản hồi quá lâu. Bấm “Tính lại giá” để thử lại.';
  if (error.kind === 'network') return 'Không kết nối được dịch vụ tính giá. Kiểm tra mạng rồi bấm “Tính lại giá”.';
  if (error.status === 429) return 'Dịch vụ tính giá đang bận. Chờ một chút rồi bấm “Tính lại giá”.';
  if (error.status >= 500) return 'Dịch vụ tính giá tạm thời gián đoạn. Bấm “Tính lại giá” để thử lại.';
  if (/Tọa độ không hợp lệ/.test(error.message)) return 'Vị trí chưa hợp lệ. Hãy chọn lại điểm đón hoặc điểm đến.';
  return 'Chưa lấy được giá. Bấm “Tính lại giá” để thử lại.';
}

function bookingErrorMessage(error, stage) {
  if (stage === 'ride' && (['network', 'timeout', 'response'].includes(error.kind) || error.status >= 500)) {
    return 'Kết quả đặt xe chưa được xác nhận do kết nối hoặc phản hồi bị gián đoạn. '
      + 'Nếu thử đặt xe lại, có thể tạo thêm một chuyến.';
  }
  if (/Không có tài xế/.test(error.message)) return 'Hiện chưa có tài xế phù hợp. Bạn có thể thử đặt xe lại sau.';
  if (/tên.*hợp lệ/i.test(error.message)) return 'Tên chưa hợp lệ. Hãy kiểm tra lại tên rồi xác nhận đặt xe.';
  if (error.kind === 'timeout') return 'Dịch vụ phản hồi quá lâu. Thông tin chuyến vẫn được giữ; bạn có thể thử đặt xe lại.';
  if (error.kind === 'network') return 'Không kết nối được dịch vụ. Kiểm tra mạng rồi bấm “Thử đặt xe lại”.';
  return 'Chưa đặt được xe do dịch vụ tạm thời gặp lỗi. Thông tin chuyến vẫn được giữ; bạn có thể thử đặt xe lại.';
}

function syncBookingButton() {
  const name = $('name').value.trim();
  $('book').disabled = booking || bookingComplete || quoteState !== 'ready' || !name || name.length > 80 || !pickup || !destination;
  $('book').textContent = booking ? 'Đang tìm tài xế...' : bookingComplete ? 'Chuyến đã được đặt'
    : bookingFailed ? 'Thử đặt xe lại' : 'Xác nhận đặt xe';
  $('retryQuote').disabled = booking || quoteState === 'loading' || !pickup || !destination;
}

function setBookingState(active) {
  booking = active;
  if (active) {
    locationRequest++;
    for (const kind of Object.keys(placeSearches)) cancelPlaceSearch(kind);
  }
  for (const id of ['name', 'method', 'choosePickup', 'chooseDestination', 'locate', 'pickupSearch', 'destinationSearch', 'clearPoints']) {
    $(id).disabled = active || (!map && ['choosePickup', 'chooseDestination'].includes(id));
  }
  for (const [kind, state] of Object.entries(placeSearches)) {
    $(state.button).disabled = active || state.busy;
    $(kind + 'Clear').disabled = active;
  }
  $('bookingForm').setAttribute('aria-busy', String(active));
  syncBookingButton();
}

function setQuoteState(state, quote, errorMessage = '') {
  quoteState = state;
  $('retryQuote').hidden = state !== 'error';
  $('quoteFeedback').classList.toggle('error', state === 'error');
  $('fareEstimate').setAttribute('aria-busy', String(state === 'loading'));
  if (state === 'ready') {
    $('distance').textContent = quote.distanceKm + ' km';
    $('fare').textContent = money(quote.fare);
    $('quoteStatus').textContent = 'Giá dự kiến đã được cập nhật.';
  } else {
    // A quote is valid only for the currently selected pair of points.
    $('distance').textContent = '— km';
    $('fare').textContent = '— ₫';
    $('quoteStatus').textContent = state === 'loading'
      ? 'Đang tính giá cho chuyến đi…'
      : state === 'error'
        ? errorMessage || 'Chưa lấy được giá. Bấm “Tính lại giá” để thử lại.'
        : 'Chọn điểm đón và điểm đến để tính giá.';
  }
  syncBookingButton();
}

function setMode(m) {
  if (booking) return;
  mode = m;
  $('choosePickup').classList.toggle('active', m === 'pickup');
  $('chooseDestination').classList.toggle('active', m === 'destination');
}

$('choosePickup').onclick = () => setMode('pickup');
$('chooseDestination').onclick = () => setMode('destination');
$('name').addEventListener('input', () => {
  if (booking) return;
  if (bookingComplete || restoreController) clearRideResult();
  if (messageSource === 'booking' || messageSource === 'form') showMessage();
  syncBookingButton();
});
$('method').addEventListener('change', () => {
  if (booking) return;
  if (bookingComplete || restoreController) clearRideResult();
  syncBookingButton();
});

function cancelPlaceSearch(kind) {
  const state = placeSearches[kind];
  clearTimeout(state.timer);
  state.timer = null;
  state.request++;
  state.resultVersion++;
  state.query = '';
  state.bias = '';
  if (state.controller) state.controller.abort();
  state.controller = null;
  state.busy = false;
  state.items = [];
  state.activeIndex = -1;
  $(state.button).disabled = booking;
  $(kind + 'SearchForm').setAttribute('aria-busy', 'false');
  $(kind + 'Results').replaceChildren();
  $(kind + 'Results').hidden = true;
  $(kind + 'Search').setAttribute('aria-expanded', 'false');
  $(kind + 'Search').setAttribute('aria-activedescendant', '');
  $(kind + 'Loading').hidden = true;
  showSuggestionPanel(kind, false);
}

function showSuggestionPanel(kind, open) {
  $(kind + 'Dropdown').hidden = !open;
  $(kind + 'Autocomplete').classList.toggle('open', open);
  $(kind + 'Search').setAttribute('aria-expanded', String(open));
}

function showSuggestionLoading(kind, loading) {
  $(kind + 'Loading').hidden = !loading;
  $(kind + 'LoadingText').textContent = placeSearches[kind].items.length ? 'Đang cập nhật…' : 'Đang tìm địa điểm…';
  showSuggestionPanel(kind, loading || placeSearches[kind].items.length > 0);
}

function appendSuggestionName(element, name, query) {
  const normalizedName = matchTextKey(name);
  const normalizedQuery = matchTextKey(query);
  const start = normalizedName.indexOf(normalizedQuery);
  if (!normalizedQuery || start < 0) {
    element.textContent = name;
    return;
  }
  // Map normalized characters back to the original text, including Vietnamese combining marks.
  const characters = [];
  const offsets = [];
  let offset = 0;
  for (const character of name) {
    const normalized = character.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/đ/g, 'd');
    for (const part of normalized) { characters.push(part); offsets.push(offset); }
    offset += character.length;
  }
  const index = characters.join('').indexOf(normalizedQuery);
  if (index < 0) { element.textContent = name; return; }
  const from = offsets[index];
  const next = offsets[index + normalizedQuery.length] ?? name.length;
  const before = document.createElement('b');
  before.textContent = name.slice(0, from);
  const typed = document.createElement('span');
  typed.className = 'suggestion-typed';
  typed.textContent = name.slice(from, next);
  const completion = document.createElement('b');
  completion.textContent = name.slice(next);
  element.append(before, typed, completion);
}

function searchStatus(kind, text, error = false) {
  $(kind + 'SearchStatus').textContent = text;
  $(kind + 'SearchStatus').classList.toggle('error', error);
}

function cancelPointAddress(kind) {
  const details = pointDetails[kind];
  if (details.resolving) {
    showPointDetails(kind, 'Vị trí đã chọn trên bản đồ', 'Chưa tìm được địa chỉ. Bạn có thể nhập tên để chọn lại.');
  }
  details.resolving = false;
  details.request++;
  if (details.controller) details.controller.abort();
  details.controller = null;
}

function showPointDetails(kind, label, note = '') {
  const details = pointDetails[kind];
  const point = kind === 'pickup' ? pickup : destination;
  const marker = kind === 'pickup' ? pickupMarker : destinationMarker;
  details.label = label;
  $(kind + 'Label').textContent = label;
  $(kind + 'AddressNote').textContent = note;
  $(kind + 'AddressNote').hidden = !note;
  const coordinates = point ? `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}` : '';
  $(kind + 'Label').setAttribute('title', coordinates);
  if (marker && point) {
    const caption = kind === 'pickup' ? 'Đón' : 'Đến';
    const tooltip = document.createElement('span');
    tooltip.textContent = `${caption}: ${label.split(',')[0]}`;
    const popup = document.createElement('div');
    popup.textContent = `${placeSearches[kind].caption}: ${label}. Tọa độ: ${coordinates}`;
    if (details.marker === marker) {
      marker.setTooltipContent(tooltip);
      marker.setPopupContent(popup);
    } else {
      marker.bindTooltip(tooltip, {
        permanent: true, direction: kind === 'pickup' ? 'top' : 'bottom', className: 'point-map-label'
      }).bindPopup(popup);
      details.marker = marker;
    }
  }
  // Enrich only the labels belonging to this exact selection, including a submitted trip.
  if (activeTrip?.addressVersions[kind] === details.request) activeTrip.labels[kind] = label;
  if (displayedRoute?.trip.addressVersions[kind] === details.request) {
    displayedRoute.trip.labels[kind] = label;
    displayedRoute.fields[kind].textContent = label;
    if (activeRide?.trip === displayedRoute.trip) rememberRide(activeRide.ride, activeRide.trip);
  }
}

function resolvePointAddress(kind, point) {
  const details = pointDetails[kind];
  const request = details.request;
  const controller = new AbortController();
  details.controller = controller;
  details.resolving = true;
  showPointDetails(kind, 'Đang xác định địa chỉ…', 'Vị trí trên bản đồ đã được chọn.');
  const params = new URLSearchParams({ lat: point.lat, lng: point.lng });
  api('places/reverse?' + params, undefined, { signal: controller.signal }).then(data => {
    if (request !== details.request) return;
    const result = data?.results?.[0];
    const label = result?.label;
    if (typeof label !== 'string' || !label.trim()) throw Error('Address not found');
    details.resolving = false;
    const areaOnly = result.match === 'area';
    const expanded = result.searchRadiusMeters > 100;
    const note = areaOnly
      ? 'Chưa có tên đường hoặc số nhà sát ghim. Đây là khu vực lân cận để tham khảo; vị trí ghim được giữ nguyên.'
      : expanded
        ? 'Địa chỉ tham khảo từ phạm vi tra cứu mở rộng, có thể cách xa ghim. Vị trí ghim được giữ nguyên.'
        : 'Địa chỉ gần điểm đã chọn; vị trí trên bản đồ được giữ nguyên.';
    showPointDetails(kind, (areaOnly ? 'Khu vực lân cận: ' : 'Gần ') + label, note);
    $(kind + 'Search').value = label;
    $(kind + 'Clear').hidden = false;
  }).catch(() => {
    if (request !== details.request) return;
    details.resolving = false;
    showPointDetails(kind, 'Vị trí đã chọn trên bản đồ', 'Chưa tìm được địa chỉ. Bạn có thể nhập tên để chọn lại.');
  }).finally(() => {
    if (request === details.request) details.controller = null;
  });
}

function appendRideRoute(panel, trip) {
  const route = panel;
  route.replaceChildren();
  const fields = {};
  for (const kind of ['pickup', 'destination']) {
    const row = document.createElement('p');
    const caption = document.createElement('strong');
    caption.textContent = kind === 'pickup' ? 'Điểm đón: ' : 'Điểm đến: ';
    const value = document.createElement('span');
    value.textContent = trip.labels[kind];
    fields[kind] = value;
    row.append(caption, value);
    route.append(row);
  }
  displayedRoute = { trip, fields };
}

function forgetSavedRide() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(TRIP_STORAGE_KEY);
  } catch { /* The app also works with browser storage disabled. */ }
}

function clearRideResult() {
  rideVersion++;
  restoreController?.abort();
  refreshController?.abort();
  restoreController = refreshController = null;
  refreshingRide = false;
  activeRide = null;
  forgetSavedRide();
  $('refreshRide').disabled = false;
  $('rideUpdated').textContent = '';
  if (driverLine) map?.removeLayer(driverLine);
  driverLine = null;
  bookingComplete = false;
  $('ride').hidden = true;
  displayedRoute = null;
  if (driverMarker) map?.removeLayer(driverMarker);
  driverMarker = null;
}

function rememberRide(ride, trip) {
  try {
    localStorage.setItem(STORAGE_KEY, ride.id);
    localStorage.setItem(TRIP_STORAGE_KEY, JSON.stringify({
      id: ride.id, name: trip.name, pickup: trip.pickup, destination: trip.destination,
      labels: trip.labels, method: trip.method
    }));
  } catch { /* Booking does not depend on persistent browser storage. */ }
}

function showRideResult(ride, trip, { focusResult = true } = {}) {
  activeRide = { ride, trip };
  rememberRide(ride, trip);
  if (driverMarker) map?.removeLayer(driverMarker);
  if (driverLine) map?.removeLayer(driverLine);
  const assigned = ride.status === 'driver_assigned';
  $('rideHeading').textContent = assigned ? 'Đặt xe thành công' : 'Chuyến đi đã được ghi nhận';
  $('rideStatus').textContent = assigned ? 'Đã phân công tài xế' : 'Đã ghi nhận chuyến';
  $('ridePassenger').textContent = trip.name;
  $('driverName').textContent = ride.driver.name;
  $('driverVehicle').textContent = ride.driver.vehicle;
  $('driverPlate').textContent = ride.driver.plate;
  $('driverAvatar').textContent = ride.driver.name.trim().split(/\s+/).slice(-2).map(part => [...part][0]).join('').toUpperCase();
  $('rideId').textContent = ride.id;
  $('rideFare').textContent = money(ride.fare);
  $('rideDistance').textContent = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(ride.distanceKm) + ' km';
  const cash = ride.payment.method === 'cash';
  const paid = !cash && ride.payment.status === 'paid';
  const cashPending = cash && ride.payment.status === 'pay_on_arrival';
  $('ridePaymentMethod').textContent = cash ? 'Tiền mặt' : 'Thanh toán trực tuyến giả lập';
  $('ridePaymentStatus').textContent = paid ? 'Đã thanh toán giả lập' : cashPending ? 'Chưa thanh toán' : 'Chưa xác nhận thanh toán';
  $('ridePaymentStatus').classList.toggle('paid', paid);
  $('ridePaymentNote').textContent = paid ? 'Giao dịch mô phỏng, không trừ tiền thật.'
    : cashPending ? 'Trả tiền mặt cho tài xế khi hoàn thành chuyến.' : 'Dịch vụ chưa cung cấp trạng thái thanh toán được xác nhận.';
  appendRideRoute($('rideRoute'), trip);
  const popup = document.createElement('div');
  popup.textContent = `Tài xế mô phỏng: ${ride.driver.name} · ${ride.driver.vehicle} · ${ride.driver.plate}`;
  if (map) {
    driverMarker = L.circleMarker([ride.driver.lat, ride.driver.lng], {
      radius: 9, color: '#fff', weight: 3, fillColor: '#527eea', fillOpacity: 1
    }).addTo(map).bindPopup(popup);
    map.fitBounds([
      [trip.pickup.lat, trip.pickup.lng], [trip.destination.lat, trip.destination.lng],
      [ride.driver.lat, ride.driver.lng]
    ], { padding: [35, 35] });
    driverLine = L.polyline([[ride.driver.lat, ride.driver.lng], [trip.pickup.lat, trip.pickup.lng]], {
      color: '#527eea', weight: 2, dashArray: '4 6'
    }).addTo(map);
  }
  bookingComplete = true;
  syncBookingButton();
  $('ride').hidden = false;
  if (focusResult) $('rideHeading').focus({ preventScroll: true });
  const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (focusResult) $('ride').scrollIntoView?.({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' });
}

function clearPoint(kind) {
  cancelPointAddress(kind);
  clearRideResult();
  pointDetails[kind].marker = null;
  if (kind === 'pickup') {
    locationRequest++;
    pickup = null;
    if (pickupMarker) map?.removeLayer(pickupMarker);
    pickupMarker = null;
  } else {
    destination = null;
    if (destinationMarker) map?.removeLayer(destinationMarker);
    destinationMarker = null;
  }
  if (line) map?.removeLayer(line);
  line = null;
  quoteRequest++;
  if (quoteController) quoteController.abort();
  quoteController = null;
  showPointDetails(kind, 'Chưa chọn ' + placeSearches[kind].caption);
  showMessage();
  bookingFailed = false;
  $('book').textContent = 'Xác nhận đặt xe';
  setQuoteState('idle');
}

function initPlaceSearch(kind) {
  const state = placeSearches[kind];
  const input = $(kind + 'Search');
  const onInput = () => {
    if (booking) return;
    const query = input.value.trim();
    $(kind + 'Clear').hidden = !input.value;
    const bias = searchBiasKey(kind);
    const continuing = query.length >= 2 && query.length <= 160 &&
      (state.busy || state.timer !== null) && state.bias === bias &&
      matchTextKey(query).startsWith(matchTextKey(state.query));
    if (!continuing) cancelPlaceSearch(kind);
    clearPoint(kind);
    if (query.length < 2) {
      searchStatus(kind, 'Nhập từ 2 ký tự; có thể gõ dở tên để xem gợi ý.');
      return;
    }
    if (query.length > 160) return;
    const cached = cachedSuggestions(query, bias);
    renderSuggestions(cached.results, state.request);
    if (cached.exact) {
      clearTimeout(state.timer);
      state.timer = null;
      showSuggestionLoading(kind, state.busy);
      return;
    }
    searchStatus(kind, cached.results.length ? 'Đang cập nhật thêm gợi ý…' : 'Đang tìm gợi ý…');
    showSuggestionLoading(kind, true);
    scheduleSearch();
  };
  function scheduleSearch() {
    if (booking || state.busy || state.timer !== null) return;
    state.query = input.value.trim();
    state.bias = searchBiasKey(kind);
    // Keep this deadline when more letters arrive: a long typing burst still searches.
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!booking) performSearch();
    }, 1);
  }
  input.addEventListener('input', onInput);
  input.addEventListener('focus', () => {
    if (booking || input.value.trim().length < 2) return;
    const cached = cachedSuggestions(input.value, searchBiasKey(kind));
    if (cached.results.length) renderSuggestions(cached.results, state.request);
  });
  input.addEventListener('blur', () => cancelPlaceSearch(kind));
  $(kind + 'Clear').onclick = () => {
    if (booking) return;
    input.value = '';
    onInput();
    input.focus();
  };
  input.addEventListener('compositionstart', () => {
    state.composing = true;
    cancelPlaceSearch(kind);
  });
  input.addEventListener('compositionend', () => { state.composing = false; onInput(); });
  input.addEventListener('keydown', event => {
    if (booking || state.composing || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelPlaceSearch(kind);
      searchStatus(kind, 'Đã đóng gợi ý. Nhập tiếp hoặc bấm Tìm để mở lại.');
      return;
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && state.items.length) {
      event.preventDefault();
      if (state.activeIndex < 0) state.activeIndex = event.key === 'ArrowDown' ? 0 : state.items.length - 1;
      else state.activeIndex = (state.activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + state.items.length) % state.items.length;
      state.items.forEach((item, index) => {
        const active = index === state.activeIndex;
        item.classList.toggle('active', active);
        item.setAttribute('aria-selected', String(active));
      });
      const active = state.items[state.activeIndex];
      input.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter' && state.activeIndex >= 0) {
      event.preventDefault();
      state.items[state.activeIndex].onclick();
    }
  });

  function renderSuggestions(results, request, preserveActive = false) {
    const activeKey = preserveActive ? state.items[state.activeIndex]?.getAttribute('data-place-key') : null;
    const resultVersion = ++state.resultVersion;
    state.items = [];
    state.activeIndex = -1;
    $(kind + 'Results').replaceChildren();
    input.setAttribute('aria-activedescendant', '');
    $(kind + 'Results').hidden = !results.length;
    showSuggestionPanel(kind, !!results.length);
    if (!results.length) {
      searchStatus(kind, 'Không tìm thấy địa điểm. Hãy thêm quận, thành phố hoặc chọn trên bản đồ.');
      return;
    }
    for (const result of results) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'place-result';
      button.id = `${kind}-suggestion-${request}-${state.items.length}`;
      button.tabIndex = -1;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', 'false');
      button.setAttribute('aria-label', result.label);
      button.setAttribute('title', result.label);
      const key = `${result.lat},${result.lng},${result.label}`;
      button.setAttribute('data-place-key', key);
      button.onmousedown = event => event.preventDefault();
      const name = document.createElement('strong');
      appendSuggestionName(name, result.name, input.value.trim());
      const address = document.createElement('small');
      address.textContent = result.address || result.label;
      button.append(name, address);
      button.onclick = () => {
        if (booking || request !== state.request || resultVersion !== state.resultVersion) return;
        setMode(kind);
        setPoint({ lat: result.lat, lng: result.lng }, result.label);
        if (pickup && destination) {
          map?.fitBounds([[pickup.lat, pickup.lng], [destination.lat, destination.lng]], {
            padding: [35, 35], maxZoom: 15
          });
        } else map?.setView([result.lat, result.lng], 15);
      };
      item.append(button);
      $(kind + 'Results').append(item);
      state.items.push(button);
      if (key === activeKey) {
        state.activeIndex = state.items.length - 1;
        button.classList.toggle('active', true);
        button.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', button.id);
      }
    }
    searchStatus(kind, `Tìm thấy ${results.length} địa điểm. Chọn đúng địa chỉ; có thể dùng phím lên/xuống và Enter.`);
  }

  async function performSearch() {
    if (booking || state.busy) return;
    const query = $(kind + 'Search').value.trim();
    clearTimeout(state.timer);
    state.timer = null;
    clearPoint(kind);
    if (query.length < 2 || query.length > 160) {
      cancelPlaceSearch(kind);
      searchStatus(kind, 'Vui lòng nhập tên hoặc địa chỉ từ 2 đến 160 ký tự.', true);
      return;
    }
    const request = ++state.request;
    const biasKey = searchBiasKey(kind);
    state.query = query;
    state.bias = biasKey;
    const cached = cachedSuggestions(query, biasKey);
    renderSuggestions(cached.results, request, true);
    if (cached.exact) return;
    const controller = new AbortController();
    state.controller = controller;
    state.busy = true;
    showSuggestionLoading(kind, true);
    $(state.button).disabled = true;
    $(kind + 'SearchForm').setAttribute('aria-busy', 'true');
    searchStatus(kind, cached.results.length ? 'Đang cập nhật thêm gợi ý…' : `Đang tìm ${state.caption}…`);
    const params = new URLSearchParams({ q: query });
    const bias = kind === 'pickup' ? destination : pickup;
    if (bias) {
      params.set('lat', bias.lat);
      params.set('lng', bias.lng);
    }
    try {
      const data = await api('places?' + params, undefined, { signal: controller.signal });
      if (request !== state.request || booking) return;
      if (!Array.isArray(data?.results)) throw Error('Kết quả tìm kiếm không hợp lệ. Vui lòng thử lại.');
      const results = data.results.filter(validSuggestion).slice(0, 5);
      rememberSuggestions(query, biasKey, results);
      // A prefix reply can help the newer text, but never replace it with unrelated options.
      const current = input.value.trim();
      renderSuggestions(searchTextKey(current) === searchTextKey(query)
        ? results : cachedSuggestions(current, biasKey).results, request, true);
      if (searchTextKey(current) !== searchTextKey(query)) searchStatus(kind, 'Đang cập nhật thêm gợi ý…');
    } catch (error) {
      if (request !== state.request || booking) return;
      searchStatus(kind, state.items.length
        ? 'Chưa cập nhật được gợi ý mới. Bạn vẫn có thể chọn địa chỉ đang hiển thị.' : error.message, true);
    } finally {
      if (request === state.request) {
        state.controller = null;
        state.busy = false;
        $(state.button).disabled = booking;
        $(kind + 'SearchForm').setAttribute('aria-busy', 'false');
        showSuggestionLoading(kind, false);
        const current = input.value.trim();
        if (current.length >= 2 && current.length <= 160 &&
            searchTextKey(current) !== searchTextKey(query) && !cachedSuggestions(current, searchBiasKey(kind)).exact) {
          scheduleSearch();
          showSuggestionLoading(kind, true);
        }
      }
    }
  }
  $(kind + 'SearchForm').onsubmit = event => {
    event.preventDefault();
    return performSearch();
  };
}

initPlaceSearch('pickup');
initPlaceSearch('destination');

function setPoint(p, label = '') {
  if (booking) return;
  const kind = mode;
  cancelPointAddress(kind);
  clearRideResult();
  const latlng = [p.lat, p.lng];
  if (mode === 'pickup') {
    locationRequest++;
    cancelPlaceSearch('pickup');
    pickup = p;
    if (pickupMarker) map?.removeLayer(pickupMarker);
    pickupMarker = map ? L.circleMarker(latlng, {
      radius: 9, color: '#fff', weight: 3, fillColor: '#16a779', fillOpacity: 1
    }).addTo(map) : null;
    $('pickupSearch').value = label;
    $('pickupClear').hidden = !label;
    searchStatus('pickup', label ? 'Đã chọn điểm đón từ kết quả tìm kiếm.' : 'Đã chọn điểm đón trên bản đồ hoặc bằng định vị.');
    setMode('destination');
  } else {
    cancelPlaceSearch('destination');
    destination = p;
    if (destinationMarker) map?.removeLayer(destinationMarker);
    destinationMarker = map ? L.circleMarker(latlng, {
      radius: 9, color: '#fff', weight: 3, fillColor: '#f2a33a', fillOpacity: 1
    }).addTo(map) : null;
    $('destinationSearch').value = label;
    $('destinationClear').hidden = !label;
    searchStatus('destination', label ? 'Đã chọn điểm đến từ kết quả tìm kiếm.' : 'Đã chọn điểm đến trên bản đồ.');
  }
  if (label) showPointDetails(kind, label);
  else resolvePointAddress(kind, p);
  showMessage();
  bookingFailed = false;
  $('book').textContent = 'Xác nhận đặt xe';

  if (pickup && destination) {
    if (line) map?.removeLayer(line);
    line = map ? L.polyline([
      [pickup.lat, pickup.lng], [destination.lat, destination.lng]
    ], { color: '#159a70', dashArray: '7 8' }).addTo(map) : null;

    requestQuote();
  }
}

function requestQuote() {
  if (booking || !pickup || !destination) return;
  if (messageSource === 'form') showMessage();
  const request = ++quoteRequest;
  if (pickup.lat === destination.lat && pickup.lng === destination.lng) {
    quoteController?.abort();
    quoteController = null;
    setQuoteState('error', undefined, 'Điểm đón và điểm đến không được trùng nhau. Hãy chọn lại một điểm.');
    return;
  }
  if (quoteController) quoteController.abort();
  const controller = new AbortController();
  quoteController = controller;
  setQuoteState('loading');
  return api('quote', { pickup: { ...pickup }, destination: { ...destination } }, {
    signal: controller.signal, timeoutMs: API_TIMEOUT_MS
  }).then(quote => {
    if (request !== quoteRequest) return;
    if (!quote || !Number.isFinite(quote.fare) || quote.fare < 0 ||
        !Number.isFinite(quote.distanceKm) || quote.distanceKm < 0) {
      throw apiError('response', 'Dữ liệu báo giá không hợp lệ.');
    }
    setQuoteState('ready', quote);
  }).catch(error => {
    if (request !== quoteRequest) return;
    setQuoteState('error', undefined, quoteErrorMessage(error));
  }).finally(() => {
    if (quoteController === controller) quoteController = null;
  });
}

$('retryQuote').onclick = () => {
  if (quoteState !== 'error' || booking) return;
  return requestQuote();
};

map?.on('click', e => setPoint({ lat: e.latlng.lat, lng: e.latlng.lng }));

$('locate').onclick = () => {
  if (booking) return;
  if (!navigator.geolocation) {
    showMessage('Trình duyệt không hỗ trợ định vị. Bạn có thể nhập điểm đón hoặc chọn trên bản đồ.', 'location');
    return;
  }
  const request = ++locationRequest;
  navigator.geolocation.getCurrentPosition(p => {
    if (booking || request !== locationRequest) return;
    setMode('pickup');
    setPoint({ lat: p.coords.latitude, lng: p.coords.longitude });
    map?.setView([p.coords.latitude, p.coords.longitude], 15);
  }, error => {
    if (booking || request !== locationRequest) return;
    const reason = error?.code === 1 ? 'Bạn chưa cho phép truy cập vị trí.'
      : error?.code === 3 ? 'Định vị mất quá nhiều thời gian.' : 'Không lấy được vị trí hiện tại.';
    showMessage(reason + ' Bạn có thể nhập điểm đón hoặc chọn trên bản đồ.', 'location');
  }, { timeout: 10000, maximumAge: 30000 });
};

$('book').onclick = async () => {
  if (booking || bookingComplete) return;
  const name = $('name').value.trim();
  showMessage();
  if (!name || name.length > 80) {
    showMessage('Vui lòng nhập tên từ 1 đến 80 ký tự.', 'form');
    $('name').focus();
    return;
  }
  if (!pickup || !destination) {
    showMessage('Vui lòng chọn điểm đón và điểm đến từ gợi ý hoặc trên bản đồ.', 'form');
    return;
  }
  if (quoteState !== 'ready') {
    showMessage(quoteState === 'loading'
      ? 'Vui lòng chờ tính giá xong trước khi đặt xe.'
      : 'Vui lòng bấm “Tính lại giá” và chờ giá thành công trước khi đặt xe.', 'form');
    return;
  }

  // Keep the confirmed coordinates and payment choice throughout the request.
  const trip = {
    name,
    pickup: { ...pickup },
    destination: { ...destination },
    method: $('method').value,
    labels: {
      pickup: pointDetails.pickup.label,
      destination: pointDetails.destination.label
    },
    addressVersions: {
      pickup: pointDetails.pickup.request,
      destination: pointDetails.destination.request
    }
  };
  activeTrip = trip;
  bookingFailed = false;
  setBookingState(true);
  clearRideResult();
  let stage = 'user';
  try {
    const user = await api('users', { name: trip.name }, { timeoutMs: API_TIMEOUT_MS });
    if (typeof user?.id !== 'string' || !user.id) throw apiError('response', 'Thông tin người dùng chưa hợp lệ.');
    stage = 'ride';
    const ride = await api('rides', {
      userId: user.id, pickup: trip.pickup, destination: trip.destination, method: trip.method
    }, { timeoutMs: API_TIMEOUT_MS });
    if (!validRide(ride, trip)) throw apiError('response', 'Thông tin chuyến đi chưa hợp lệ.');
    showRideResult(ride, trip);
  } catch (e) {
    bookingFailed = true;
    showMessage(bookingErrorMessage(e, stage), 'booking');
  } finally {
    activeTrip = null;
    setBookingState(false);
  }
};

function resetBooking() {
  if (booking) return;
  for (const kind of ['pickup', 'destination']) {
    cancelPlaceSearch(kind);
    clearPoint(kind);
    $(kind + 'Search').value = '';
    $(kind + 'Clear').hidden = true;
    searchStatus(kind, 'Nhập từ 2 ký tự để chọn ' + placeSearches[kind].caption + ' cho chuyến mới.');
  }
  setMode('pickup');
  $('pickupSearch').focus();
}

$('newRide').onclick = () => {
  if (bookingComplete) resetBooking();
};
$('clearPoints').onclick = resetBooking;

function validPoint(point) {
  return point && Number.isFinite(point.lat) && Number.isFinite(point.lng) &&
    Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180;
}

function samePoint(a, b) {
  return validPoint(a) && validPoint(b) && a.lat === b.lat && a.lng === b.lng;
}

function validRide(ride, trip) {
  return ride && typeof ride.id === 'string' && Boolean(ride.id.trim()) &&
    Number.isFinite(ride.fare) && ride.fare >= 0 &&
    Number.isFinite(ride.distanceKm) && ride.distanceKm >= 0 &&
    typeof ride.status === 'string' && Boolean(ride.status.trim()) &&
    validPoint(ride.driver) &&
    ['name', 'vehicle', 'plate'].every(key => typeof ride.driver[key] === 'string' && ride.driver[key].trim()) &&
    ['cash', 'demo'].includes(ride.payment?.method) &&
    (!trip || ride.payment.method === trip.method);
}

async function checkSystemHealth() {
  const badge = $('systemBadge');
  try {
    const health = await api('health', undefined, { timeoutMs: API_TIMEOUT_MS, allowHttpError: true });
    const names = ['user', 'driver', 'payment', 'ride'];
    const ready = names.filter(name => health?.services?.[name] === 'ok').length;
    const allReady = health?.status === 'ok' && ready === names.length;
    badge.textContent = allReady ? '● Hệ thống sẵn sàng (4/4 dịch vụ)' : `● Dịch vụ hạn chế (${ready}/4)`;
    badge.classList.toggle('degraded', !allReady);
  } catch {
    badge.textContent = '● Mất kết nối hệ thống';
    badge.classList.toggle('degraded', true);
  }
}

$('refreshRide').onclick = async () => {
  if (booking || refreshingRide || !activeRide) return;
  const version = rideVersion;
  const current = activeRide;
  const controller = new AbortController();
  refreshController = controller;
  refreshingRide = true;
  $('refreshRide').disabled = true;
  $('rideUpdated').textContent = 'Đang kiểm tra trạng thái chuyến…';
  try {
    const latest = await api('rides/' + encodeURIComponent(current.ride.id), undefined, {
      signal: controller.signal, timeoutMs: API_TIMEOUT_MS
    });
    if (version !== rideVersion) return;
    if (!validRide(latest, current.trip) || latest.id !== current.ride.id ||
        !samePoint(latest.pickup, current.trip.pickup) || !samePoint(latest.destination, current.trip.destination)) {
      throw apiError('response', 'Thông tin chuyến đi chưa hợp lệ.');
    }
    showRideResult(latest, current.trip, { focusResult: false });
    $('rideUpdated').textContent = 'Đã cập nhật trạng thái lúc ' + new Date().toLocaleTimeString('vi-VN') + '.';
  } catch (error) {
    if (version !== rideVersion) return;
    $('rideUpdated').textContent = error.kind === 'http' && error.status === 404
      ? 'Không tìm thấy chuyến trên máy chủ. Thông tin đang hiển thị là kết quả đã nhận trước đó.'
      : 'Chưa cập nhật được trạng thái. Thông tin đã nhận vẫn được giữ; bạn có thể thử kiểm tra lại.';
  } finally {
    if (version === rideVersion) {
      refreshingRide = false;
      refreshController = null;
      $('refreshRide').disabled = false;
    }
  }
};

async function restoreLastRide() {
  let savedId;
  let savedTrip;
  try {
    savedId = localStorage.getItem(STORAGE_KEY);
    savedTrip = JSON.parse(localStorage.getItem(TRIP_STORAGE_KEY) || 'null');
  } catch { /* The ride ID can still be restored if optional trip metadata is damaged. */ }
  if (!savedId) return;
  const version = rideVersion;
  const controller = new AbortController();
  restoreController = controller;
  try {
    const ride = await api('rides/' + encodeURIComponent(savedId), undefined, {
      signal: controller.signal, timeoutMs: API_TIMEOUT_MS
    });
    if (version !== rideVersion) return;
    if (!validRide(ride) || ride.id !== savedId || !validPoint(ride.pickup) || !validPoint(ride.destination)) {
      forgetSavedRide();
      return;
    }
    const metadataMatches = savedTrip?.id === ride.id && savedTrip.method === ride.payment.method &&
      samePoint(savedTrip.pickup, ride.pickup) && samePoint(savedTrip.destination, ride.destination);
    pickup = { ...ride.pickup };
    destination = { ...ride.destination };
    const trip = {
      name: metadataMatches && typeof savedTrip.name === 'string' && savedTrip.name.trim()
        ? savedTrip.name.slice(0, 80) : 'Khách đã đặt chuyến',
      pickup: { ...pickup }, destination: { ...destination }, method: ride.payment.method,
      labels: {}, addressVersions: {}
    };
    $('name').value = metadataMatches ? trip.name : '';
    $('method').value = trip.method;
    for (const kind of ['pickup', 'destination']) {
      cancelPointAddress(kind);
      const point = kind === 'pickup' ? pickup : destination;
      if (map) {
        const marker = L.circleMarker([point.lat, point.lng], {
          radius: 9, color: '#fff', weight: 3, fillColor: kind === 'pickup' ? '#16a779' : '#f2a33a', fillOpacity: 1
        }).addTo(map);
        if (kind === 'pickup') pickupMarker = marker;
        else destinationMarker = marker;
      }
      const savedLabel = metadataMatches ? savedTrip.labels?.[kind] : '';
      const label = typeof savedLabel === 'string' && savedLabel.trim() && savedLabel !== 'Đang xác định địa chỉ…'
        ? savedLabel.slice(0, 1000) : '';
      trip.addressVersions[kind] = pointDetails[kind].request;
      if (label) {
        showPointDetails(kind, label);
        $(kind + 'Search').value = label;
        $(kind + 'Clear').hidden = false;
      } else resolvePointAddress(kind, point);
      trip.labels[kind] = pointDetails[kind].label;
    }
    if (map) line = L.polyline([[pickup.lat, pickup.lng], [destination.lat, destination.lng]], {
      color: '#159a70', dashArray: '7 8'
    }).addTo(map);
    setQuoteState('ready', { fare: ride.fare, distanceKm: ride.distanceKm });
    showRideResult(ride, trip, { focusResult: false });
    $('quoteStatus').textContent = 'Đang xem chuyến đã đặt. Chọn “Đặt chuyến khác” để bắt đầu hành trình mới.';
    $('rideUpdated').textContent = 'Đã khôi phục chuyến gần nhất từ máy chủ.';
  } catch (error) {
    if (version !== rideVersion) return;
    if (error.kind === 'http' && error.status === 404) forgetSavedRide();
    else showMessage('Chưa tải được chuyến gần nhất. Bạn có thể tải lại trang để thử khôi phục.', 'restore');
  } finally {
    if (restoreController === controller) restoreController = null;
  }
}

setQuoteState('idle');
setBookingState(false);
checkSystemHealth();
restoreLastRide();
