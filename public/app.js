/*
 * FILE NÀY LÀM GÌ?
 *   Điều khiển toàn bộ chức năng trên Tab "Đặt xe" và "Màn hình Theo dõi chuyến":
 *     1. Khởi tạo bản đồ Leaflet, tự động lấy "Vị trí của tôi" làm điểm đón mặc định và hỗ trợ kéo thả ghim.
 *     2. Lưu trạng thái điểm đón, điểm đến & bộ nhớ đệm gợi ý địa điểm.
 *     3. Gọi API qua Gateway (`callApi`) kèm Bearer Token và xử lý timeout.
 *     4. Vẽ tuyến đường thật OSRM, tính báo giá (quãng đường, thời gian, giá cước).
 *     5. Thay thế form cũ bằng Màn hình Theo dõi chuyến theo 2 State Machine và đồng bộ tự động mỗi 3 giây.
 */

// ==================== 1. KHỞI TẠO BẢN ĐỒ LEAFLET ====================

const getById = id => document.getElementById(id);

let map = null;
try {
  if (typeof L !== 'undefined') {
    map = L.map('map').setView([10.7769, 106.7009], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
  }
} catch {
  map = null;
}

if (!map && getById('mapStatus')) {
  getById('mapStatus').hidden = false;
  getById('mapStatus').textContent =
    'Không tải được bản đồ. Bạn vẫn có thể nhập và chọn hai địa điểm từ gợi ý để đặt xe.';
}

// ==================== 2. BIẾN TRẠNG THÁI & BỘ NHỚ ĐỆM GỢI Ý ====================

const STORAGE_KEY = 'cloudride_last_ride_id';
const TRIP_STORAGE_KEY = 'cloudride_last_trip_v1';
const API_TIMEOUT_MS = 20000;

const RIDE_STEPS = ['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED'];

let rideVersion = 0;
let activeRide = null;
let cancellingRide = false;
let restoreController = null;
let pollTimer = null;
let countdownTimer = null;
let driverLine = null;

let pickup = null;
let destination = null;
let pickupMarker;
let destinationMarker;
let driverMarker;
let line;

let mode = 'pickup';
let quoteRequest = 0;
let quoteController = null;
let quoteState = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
let currentQuote = null;
let booking = false;
let bookingFailed = false;
let bookingComplete = false;
let messageSource = '';
let locationRequest = 0;

const placeSearches = {
  pickup: {
    request: 0,
    resultVersion: 0,
    query: '',
    bias: '',
    controller: null,
    busy: false,
    timer: null,
    items: [],
    activeIndex: -1,
    composing: false,
    button: 'searchPickup',
    caption: 'điểm đón'
  },
  destination: {
    request: 0,
    resultVersion: 0,
    query: '',
    bias: '',
    controller: null,
    busy: false,
    timer: null,
    items: [],
    activeIndex: -1,
    composing: false,
    button: 'searchDestination',
    caption: 'điểm đến'
  }
};

const suggestionCache = new Map();
const suggestionCacheStorageKey = 'cloudride-place-suggestions-v1';

const searchTextKey = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const matchTextKey = text =>
  searchTextKey(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');

function matchesSuggestion(label, query) {
  const words = matchTextKey(label).match(/[\p{L}\p{N}]+/gu) || [];
  const wanted = matchTextKey(query).match(/[\p{L}\p{N}]+/gu) || [];
  let index = 0;
  return (
    wanted.length > 0 &&
    wanted.every(word => {
      while (index < words.length && !words[index].startsWith(word)) index++;
      return index++ < words.length;
    })
  );
}

const validSuggestion = result =>
  result &&
  typeof result.label === 'string' &&
  typeof result.name === 'string' &&
  Number.isFinite(result.lat) &&
  Number.isFinite(result.lng) &&
  Math.abs(result.lat) <= 90 &&
  Math.abs(result.lng) <= 180;

try {
  const entries = JSON.parse(sessionStorage.getItem(suggestionCacheStorageKey) || '[]');
  if (Array.isArray(entries)) {
    for (const entry of entries.slice(-50)) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry;
      if (
        typeof key === 'string' &&
        typeof value?.bias === 'string' &&
        Number.isFinite(value.time) &&
        Date.now() - value.time < 5 * 60 * 1000 &&
        Array.isArray(value.results) &&
        value.results.every(validSuggestion)
      ) {
        suggestionCache.set(key, value);
      }
    }
  }
} catch {
  // Bỏ qua nếu trình duyệt tắt sessionStorage
}

function searchBiasKey(kind) {
  const bias = kind === 'pickup' ? destination : pickup;
  return bias ? `${bias.lat.toFixed(3)},${bias.lng.toFixed(3)}` : 'default';
}

function rememberSuggestions(query, bias, results) {
  const key = JSON.stringify([searchTextKey(query), bias]);
  suggestionCache.delete(key);
  suggestionCache.set(key, { bias, results, time: Date.now() });
  if (suggestionCache.size > 50) suggestionCache.delete(suggestionCache.keys().next().value);
  try {
    sessionStorage.setItem(suggestionCacheStorageKey, JSON.stringify([...suggestionCache]));
  } catch {
    // Bỏ qua lỗi lưu bộ nhớ đệm
  }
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

// ==================== 3. HÀM GỌI API & THÔNG BÁO LỖI ====================

const formatVnd = amount => new Intl.NumberFormat('vi-VN').format(amount) + ' ₫';
const formatKm = km => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(Number(km) || 0) + ' km';
const formatCountdownSec = sec => (sec >= 60 ? `${Math.floor(sec / 60)}p ${sec % 60}s` : `${sec}s`);
const apiError = (kind, message, status = 0, code) => Object.assign(new Error(message), { kind, status, code });

function getStoredAuthToken() {
  // Portal quản lý phiên của tab này, kể cả khi trình duyệt chặn lưu trữ.
  return typeof window !== 'undefined' ? window.__cloudrideAuthToken || '' : '';
}

const callApi = async (path, body, { method, signal, timeoutMs = 0, allowHttpError = false, headers: extraHeaders } = {}) => {
  const controller = timeoutMs ? new AbortController() : null;
  let timedOut = false;
  const onAbort = () => controller?.abort(signal.reason);

  if (controller && signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  const headers = { 'content-type': 'application/json' };
  if (extraHeaders && typeof extraHeaders === 'object') {
    Object.assign(headers, extraHeaders);
  }
  const authToken = getStoredAuthToken();
  const user = authToken && window.__cloudrideAuthUser;
  if (authToken) headers.authorization = 'Bearer ' + authToken;

  try {
    const response = await fetch('/api/' + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller?.signal || signal
    });

    if (response.status === 401 && user && user === window.__cloudrideAuthUser && authToken === getStoredAuthToken()) {
      window.dispatchEvent(new CustomEvent('cloudride:session-expired'));
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw apiError(response.ok ? 'response' : 'http', 'Phản hồi dịch vụ chưa hợp lệ.', response.status);
    }

    if (timedOut) throw apiError('timeout', 'Dịch vụ phản hồi quá lâu. Vui lòng thử lại.');
    if (!response.ok && !allowHttpError) {
      throw apiError(
        'http',
        typeof data?.error === 'string' ? data.error : 'Dịch vụ chưa sẵn sàng.',
        response.status,
        data?.code
      );
    }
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
  getById('message').textContent = text;
  getById('message').hidden = !text;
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

function bookingErrorMessage(error) {
  if (error.status === 401) return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để đặt xe.';
  if (error.status === 403 && error.message) return error.message;
  if (['network', 'timeout', 'response'].includes(error.kind) || error.status >= 500) {
    return error.message && /tài xế/.test(error.message)
      ? error.message
      : 'Kết quả đặt xe chưa được xác nhận do kết nối hoặc dịch vụ tạm gián đoạn. Bạn có thể thử lại.';
  }
  return error.message || 'Chưa đặt được xe. Thông tin chuyến vẫn được giữ; bạn có thể thử đặt xe lại.';
}

// ==================== 4. ĐỒNG BỘ NÚT ĐẶT XE & BÁO GIÁ ====================

function syncBookingButton() {
  // Nút đặt xe bật khi đã có 2 điểm và báo giá hợp lệ (kể cả khi chưa đăng nhập: bấm sẽ mở hộp đăng nhập)
  const isServiceable = currentQuote?.serviceable !== false;
  getById('book').disabled =
    booking ||
    bookingComplete ||
    quoteState !== 'ready' ||
    !isServiceable ||
    !pickup ||
    !destination;

  getById('book').textContent = booking
    ? 'Đang tìm tài xế...'
    : bookingFailed
      ? 'Thử đặt xe lại'
      : 'Xác nhận đặt xe';

  getById('retryQuote').disabled = booking || quoteState === 'loading' || !pickup || !destination;
}

function setBookingState(active) {
  booking = active;
  if (active) {
    locationRequest++;
    for (const kind of Object.keys(placeSearches)) cancelPlaceSearch(kind);
  }

  const fieldIds = [
    'method',
    'choosePickup',
    'chooseDestination',
    'locate',
    'pickupSearch',
    'destinationSearch',
    'clearPoints'
  ];
  for (const id of fieldIds) {
    getById(id).disabled = active || (!map && ['choosePickup', 'chooseDestination'].includes(id));
  }

  for (const [kind, state] of Object.entries(placeSearches)) {
    getById(state.button).disabled = active || state.busy;
    getById(kind + 'Clear').disabled = active;
  }

  getById('bookingForm').setAttribute('aria-busy', String(active));
  syncBookingButton();
}

function setQuoteState(state, quote, errorMessage = '') {
  quoteState = state;
  currentQuote = state === 'ready' ? quote : null;
  const isUnserviceable = state === 'ready' && quote?.serviceable === false;
  const retry = getById('retryQuote');
  const tooFar = isUnserviceable && quote.distanceKm > quote.maxDistanceKm;
  retry.hidden = state !== 'error' && (!isUnserviceable || tooFar);
  retry.textContent = isUnserviceable && !tooFar ? 'Tìm lại tài xế' : 'Tính lại giá';
  getById('quoteFeedback').classList.toggle('error', state === 'error' || isUnserviceable);
  getById('fareEstimate').setAttribute('aria-busy', String(state === 'loading'));

  const durationEl = getById('duration');
  if (state === 'ready') {
    const durationMin = quote.durationMin || Math.max(1, Math.ceil((quote.distanceKm / 25) * 60));
    getById('distance').textContent = formatKm(quote.distanceKm);
    if (durationEl) durationEl.textContent = durationMin + ' phút';
    getById('fare').textContent = formatVnd(quote.fare);
    if (isUnserviceable) {
      getById('quoteStatus').textContent =
        quote.unserviceableReason || 'Hiện tại không có tài xế gần khu vực bạn đặt.';
    } else if (quote.serviceable === null && quote.unserviceableReason) {
      getById('quoteStatus').textContent = quote.unserviceableReason;
    } else if (quote.demoSpawnWillTrigger) {
      getById('quoteStatus').textContent =
        quote.routeSource === 'osrm'
          ? 'Đã tính tuyến đường thực tế OSRM (chế độ demo sẽ điều phối tài xế gần điểm đón).'
          : 'Giá dự kiến đã cập nhật (chế độ demo sẽ điều phối tài xế gần điểm đón).';
    } else {
      getById('quoteStatus').textContent =
        quote.routeSource === 'osrm'
          ? 'Đã tính tuyến đường thực tế OSRM và giá dự kiến.'
          : 'Giá dự kiến đã được cập nhật.';
      if (quote.nearbyDriverCount > 0) {
        getById('quoteStatus').textContent += ` Có ${quote.nearbyDriverCount} tài xế gần khu vực bạn.`;
      }
    }
  } else {
    getById('distance').textContent = '— km';
    if (durationEl) durationEl.textContent = '— phút';
    getById('fare').textContent = '— ₫';
    getById('quoteStatus').textContent =
      state === 'loading'
        ? 'Đang tìm tuyến đường và tính giá…'
        : state === 'error'
          ? errorMessage || 'Chưa lấy được giá. Bấm “Tính lại giá” để thử lại.'
          : 'Chọn điểm đón và điểm đến để tính giá.';
  }

  syncBookingButton();
}

function setMapSelectionMode(nextMode) {
  if (booking) return;
  mode = nextMode;
  getById('choosePickup').classList.toggle('active', nextMode === 'pickup');
  getById('chooseDestination').classList.toggle('active', nextMode === 'destination');
}

getById('choosePickup').onclick = () => setMapSelectionMode('pickup');
getById('chooseDestination').onclick = () => setMapSelectionMode('destination');

getById('method').addEventListener('change', () => {
  if (booking) return;
  if (bookingComplete || restoreController) clearRideResult();
  syncBookingButton();
});

// ==================== 5. TÌM KIẾM GỢI Ý ĐỊA ĐIỂM & ĐỊA CHỈ NGƯỢC ====================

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

  getById(state.button).disabled = booking;
  getById(kind + 'SearchForm').setAttribute('aria-busy', 'false');
  getById(kind + 'Results').replaceChildren();
  getById(kind + 'Results').hidden = true;
  getById(kind + 'Search').setAttribute('aria-expanded', 'false');
  getById(kind + 'Search').setAttribute('aria-activedescendant', '');
  getById(kind + 'Loading').hidden = true;
  showSuggestionPanel(kind, false);
}

function showSuggestionPanel(kind, open) {
  getById(kind + 'Dropdown').hidden = !open;
  getById(kind + 'Autocomplete').classList.toggle('open', open);
  getById(kind + 'Search').setAttribute('aria-expanded', String(open));
}

function showSuggestionLoading(kind, loading) {
  getById(kind + 'Loading').hidden = !loading;
  getById(kind + 'LoadingText').textContent = placeSearches[kind].items.length
    ? 'Đang cập nhật…'
    : 'Đang tìm địa điểm…';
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

  const characters = [];
  const offsets = [];
  let offset = 0;
  for (const character of name) {
    const normalized = character.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/đ/g, 'd');
    for (const part of normalized) {
      characters.push(part);
      offsets.push(offset);
    }
    offset += character.length;
  }

  const index = characters.join('').indexOf(normalizedQuery);
  if (index < 0) {
    element.textContent = name;
    return;
  }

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
  getById(kind + 'SearchStatus').textContent = text;
  getById(kind + 'SearchStatus').classList.toggle('error', error);
}

function usableAddress(label) {
  if (typeof label !== 'string' || ['Đang xác định địa chỉ…', 'Vị trí đã chọn trên bản đồ'].includes(label.trim())) {
    return '';
  }
  return label.trim().slice(0, 200);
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
  getById(kind + 'Label').textContent = label;
  getById(kind + 'AddressNote').textContent = note;
  getById(kind + 'AddressNote').hidden = !note;

  const coordinates = point ? `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}` : '';
  getById(kind + 'Label').setAttribute('title', coordinates);

  if (marker && point) {
    const caption = kind === 'pickup' ? 'Đón' : 'Đến';
    const tooltip = document.createElement('span');
    tooltip.textContent = `${caption}: ${label.split(',')[0]}`;
    const popup = document.createElement('div');
    popup.textContent = `${placeSearches[kind].caption}: ${label}. Kéo ghim để chỉnh vị trí.`;

    if (details.marker === marker) {
      marker.setTooltipContent(tooltip);
      marker.setPopupContent(popup);
    } else {
      marker
        .bindTooltip(tooltip, {
          permanent: true,
          direction: kind === 'pickup' ? 'top' : 'bottom',
          className: 'point-map-label'
        })
        .bindPopup(popup);
      details.marker = marker;
    }
  }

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
  callApi('places/reverse?' + params, undefined, { signal: controller.signal })
    .then(data => {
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
          : 'Địa chỉ gần điểm đã chọn; kéo ghim trên bản đồ để tinh chỉnh.';

      showPointDetails(kind, (areaOnly ? 'Khu vực lân cận: ' : 'Gần ') + label, note);
      getById(kind + 'Search').value = label;
      getById(kind + 'Clear').hidden = false;
    })
    .catch(() => {
      if (request !== details.request) return;
      details.resolving = false;
      showPointDetails(kind, 'Vị trí đã chọn trên bản đồ', 'Chưa tìm được địa chỉ. Bạn có thể nhập tên để chọn lại.');
    })
    .finally(() => {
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

function stopRidePolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function forgetSavedRide() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(TRIP_STORAGE_KEY);
  } catch {
    // Bỏ qua nếu trình duyệt chặn localStorage
  }
}

function clearRideResult() {
  rideVersion++;
  stopRidePolling();
  restoreController?.abort();
  restoreController = null;
  activeRide = null;
  cancellingRide = false;
  forgetSavedRide();

  if (driverLine) map?.removeLayer(driverLine);
  driverLine = null;
  bookingComplete = false;
  getById('bookingForm').hidden = false;
  getById('ride').hidden = true;
  if (getById('rideUpdated')) getById('rideUpdated').textContent = '';
  displayedRoute = null;
  if (driverMarker) map?.removeLayer(driverMarker);
  driverMarker = null;
}

function rememberRide(ride, trip) {
  try {
    localStorage.setItem(STORAGE_KEY, ride.id);
    localStorage.setItem(
      TRIP_STORAGE_KEY,
      JSON.stringify({
        id: ride.id,
        userId: trip.userId || ride.userId,
        name: trip.name,
        pickup: trip.pickup,
        destination: trip.destination,
        labels: trip.labels,
        method: trip.method
      })
    );
  } catch {
    // Đặt xe vẫn hoạt động nếu trình duyệt chặn localStorage
  }
}

// ==================== 6. TẠO GHIM KÉO THẢ & BẢN ĐỒ ====================

function createTripMarker(kind, latlng) {
  if (!map) return null;
  if (typeof L.marker === 'function' && typeof L.divIcon === 'function') {
    const marker = L.marker(latlng, {
      draggable: true,
      icon: L.divIcon({
        className: 'map-pin-wrap',
        html: `<span class="map-pin map-pin-${kind}"></span>`,
        iconSize: [20, 20],
        iconAnchor: [10, 10]
      })
    }).addTo(map);
    marker.on('dragend', () => {
      if (booking || bookingComplete) {
        const anchor = kind === 'pickup' ? pickup : destination;
        if (anchor) marker.setLatLng([anchor.lat, anchor.lng]);
        return;
      }
      const pos = marker.getLatLng();
      setMapSelectionMode(kind);
      selectTripPoint({ lat: Number(pos.lat.toFixed(6)), lng: Number(pos.lng.toFixed(6)) });
    });
    return marker;
  }

  return L.circleMarker(latlng, {
    radius: 9,
    color: '#fff',
    weight: 3,
    fillColor: kind === 'pickup' ? '#16a779' : '#f2a33a',
    fillOpacity: 1
  }).addTo(map);
}

function createDriverMapMarker(latlng, popup) {
  if (!map) return null;
  if (typeof L.marker === 'function' && typeof L.divIcon === 'function') {
    return L.marker(latlng, {
      icon: L.divIcon({
        className: 'map-pin-wrap',
        html: '<span class="map-pin map-pin-driver">🚕</span>',
        iconSize: [26, 26],
        iconAnchor: [13, 13]
      })
    })
      .addTo(map)
      .bindPopup(popup);
  }
  return L.circleMarker(latlng, {
    radius: 9,
    color: '#fff',
    weight: 3,
    fillColor: '#527eea',
    fillOpacity: 1
  })
    .addTo(map)
    .bindPopup(popup);
}

function drawTripPolyline(coords, isEstimated = false, bounds = coords) {
  if (!map || !Array.isArray(coords) || coords.length < 2) return;
  if (line) map.removeLayer(line);
  line = L.polyline(coords, {
    color: '#0d7a5f',
    weight: isEstimated ? 3 : 4,
    dashArray: isEstimated ? '7 8' : undefined,
    opacity: 0.9
  }).addTo(map);
  map.fitBounds(bounds, { padding: [42, 42], maxZoom: 16 });
}

// ==================== 7. MÀN HÌNH THEO DÕI CHUYẾN (THAY THẾ FORM CŨ) ====================

function updateCountdownText(ride) {
  const el = getById('searchingCountdown');
  if (!el) return;
  if (ride.status !== 'SEARCHING' || !ride.offerExpiresAt) {
    el.textContent = '';
    return;
  }
  const sec = Math.max(0, Math.ceil((Date.parse(ride.offerExpiresAt) - Date.now()) / 1000));
  el.textContent = sec > 0 ? `Chờ tài xế nhận chuyến (${formatCountdownSec(sec)})…` : 'Hết thời gian chờ tài xế…';
}

function startRidePolling() {
  stopRidePolling();
  if (typeof setInterval !== 'function' || !activeRide) return;

  const status = activeRide.ride?.status;
  if (!activeRide.ride.paymentSyncPending && !['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
    return;
  }

  // Cập nhật đếm ngược mỗi giây khi đang tìm tài xế
  if (status === 'SEARCHING') {
    countdownTimer = setInterval(() => {
      if (activeRide?.ride?.status === 'SEARCHING') {
        updateCountdownText(activeRide.ride);
      } else {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    }, 1000);
  }

  // Tiếp tục theo dõi cả chuyến đã kết thúc nếu thanh toán còn chờ đồng bộ.
  pollTimer = setInterval(async () => {
    if (!activeRide || (typeof document !== 'undefined' && document.hidden)) return;
    const current = activeRide;
    try {
      const latest = await callApi('rides/' + encodeURIComponent(current.ride.id), undefined, {
        timeoutMs: API_TIMEOUT_MS
      });
      // Một lần hủy hoặc cập nhật mới hơn đã thay thế màn hình cũ.
      if (current !== activeRide) return;
      if (latest?.id !== current.ride.id || !isValidRideResponse(latest, current.trip)) {
        throw apiError('response', 'Thông tin chuyến đi chưa hợp lệ.');
      }
      showRideResult(latest, current.trip, { focusResult: false });
      const updatedEl = getById('rideUpdated');
      if (updatedEl) {
        updatedEl.textContent =
          'Đồng bộ lúc ' + new Date().toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
      }
    } catch {
      if (current !== activeRide) return;
      const updatedEl = getById('rideUpdated');
      if (updatedEl) updatedEl.textContent = 'Chưa cập nhật được chuyến đi. Đang thử kết nối lại…';
    }
  }, 3000);
}

function renderStepper(status) {
  const stepper = getById('rideStepper');
  if (!stepper || typeof stepper.querySelectorAll !== 'function') return;
  const activeIdx = RIDE_STEPS.indexOf(status);
  for (const li of stepper.querySelectorAll('li')) {
    const step = li.dataset?.step;
    const idx = RIDE_STEPS.indexOf(step);
    li.classList.remove('done', 'current', 'cancelled');
    if (status === 'CANCELLED') {
      if (idx === 0) li.classList.add('cancelled');
    } else if (idx < activeIdx || status === 'COMPLETED') {
      li.classList.add('done');
    } else if (idx === activeIdx) {
      li.classList.add('current');
    }
  }
}

function renderRideDriverOrSearching(ride) {
  const searchingBox = getById('searchingBox');
  const driverBox = getById('rideDriverBox');
  const cancelBanner = getById('rideCancelledBanner');

  if (ride.status === 'SEARCHING') {
    if (searchingBox) searchingBox.hidden = false;
    if (driverBox) driverBox.hidden = true;
    if (cancelBanner) cancelBanner.hidden = true;
    const headlineEl = getById('searchingHeadline');
    if (headlineEl) headlineEl.textContent = ride.nearbyDriverCount > 0
      ? 'Đang chờ tài xế nhận chuyến…' : 'Đang tìm xe quanh điểm đón…';
    const hintEl = getById('offeredDriverHint');
    if (hintEl) {
      if (ride.nearbyDriverCount > 0) {
        hintEl.textContent = `Có ${ride.nearbyDriverCount} tài xế gần khu vực bạn.`;
      } else if (ride.nearbyDriverCount === 0) {
        hintEl.textContent = 'Hiện tại không có tài xế gần khu vực bạn đặt. Hệ thống vẫn đang tìm xe.';
      } else {
        hintEl.textContent = 'Đang quét các tài xế trực tuyến trong khu vực…';
      }
    }
    updateCountdownText(ride);
    return;
  }

  if (searchingBox) searchingBox.hidden = true;
  if (cancelBanner) {
    cancelBanner.hidden = ride.status !== 'CANCELLED';
    if (ride.status === 'CANCELLED') {
      cancelBanner.textContent = ride.cancelReason || 'Chuyến đi đã bị hủy.';
    }
  }

  if (!ride.driver || !driverBox) {
    if (driverBox) driverBox.hidden = true;
    return;
  }

  driverBox.hidden = false;
  getById('driverName').textContent = ride.driver.name;
  getById('driverVehicle').textContent = ride.driver.vehicle;
  getById('driverPlate').textContent = ride.driver.plate;
  getById('driverAvatar').textContent = ride.driver.name
    .trim()
    .split(/\s+/)
    .slice(-2)
    .map(part => [...part][0])
    .join('')
    .toUpperCase();

  const etaEl = getById('driverEta');
  if (!etaEl) return;
  const sim = ride.simulatedDriverPos;
  if (ride.status === 'ASSIGNED' && sim) {
    etaEl.textContent = `Tài xế cách bạn ${formatKm(sim.remainingKm)}, khoảng ${sim.remainingMin} phút`;
  } else if (ride.status === 'ARRIVED') {
    etaEl.textContent = 'Tài xế đã đến điểm đón của bạn';
  } else if (ride.status === 'IN_PROGRESS' && sim) {
    etaEl.textContent = `Còn ${formatKm(sim.remainingKm)} đến điểm đến (~${sim.remainingMin} phút)`;
  } else if (ride.status === 'COMPLETED') {
    etaEl.textContent = 'Đã đến điểm đến';
  } else {
    etaEl.textContent = '';
  }
}

function renderRidePaymentDetails(ride) {
  const cash = ride.payment.method === 'cash';
  const payBadgeMeta = {
    PENDING: { label: 'Chưa thanh toán', paid: false, note: 'Trả tiền mặt cho tài xế khi hoàn thành chuyến.' },
    AUTHORIZED: {
      label: 'Đang giữ tiền tạm (giả lập)',
      paid: false,
      note: 'Số tiền được tạm giữ; chỉ trừ thật khi hoàn thành chuyến.'
    },
    CAPTURED: {
      label: cash ? 'Đã thu tiền mặt' : 'Đã thanh toán giả lập',
      paid: true,
      note: cash ? 'Tài xế đã xác nhận thu tiền mặt khi hoàn thành.' : 'Giao dịch giả lập đã hoàn tất.'
    },
    REFUNDED: {
      label: 'Đã hoàn / hủy giữ tiền',
      paid: false,
      note: 'Chuyến đi đã hủy; số tiền giữ tạm đã được hoàn lại.'
    },
    CANCELLED: {
      label: 'Đã hủy thanh toán',
      paid: false,
      note: 'Chuyến đi đã hủy, không phát sinh thu phí.'
    }
  };
  const payInfo = ride.paymentSyncPending
    ? {
        label: 'Chờ đồng bộ thanh toán',
        paid: false,
        note: 'Hệ thống chưa xác nhận giao dịch. Vui lòng kiểm tra lại trong Lịch sử và Giao dịch.'
      }
    : payBadgeMeta[ride.payment.status] || payBadgeMeta.PENDING;
  getById('ridePaymentMethod').textContent = cash ? 'Tiền mặt' : 'Ví trực tuyến giả lập';
  getById('ridePaymentStatus').textContent = payInfo.label;
  getById('ridePaymentStatus').classList.toggle('paid', payInfo.paid);
  getById('ridePaymentNote').textContent = payInfo.note;
}

function renderRideMapLayers(ride, trip, previous) {
  if (!map) return;
  const simPos = ride.simulatedDriverPos;
  const carCoords = isValidPoint(simPos) ? simPos : ride.driver;
  const showCar = ride.driver && isValidPoint(carCoords);
  const approach = Array.isArray(ride.approachRoute?.coordinates) ? ride.approachRoute.coordinates : [];
  // Căn lại khi đổi bước hoặc vừa có vị trí xe, giữ mức thu phóng giữa các lần thăm dò.
  if (previous?.id !== ride.id || previous?.status !== ride.status || (showCar && !previous?.driver)) {
    const route = Array.isArray(ride.routeGeometry) && ride.routeGeometry.length >= 2
      ? ride.routeGeometry
      : [[trip.pickup.lat, trip.pickup.lng], [trip.destination.lat, trip.destination.lng]];
    const bounds = ride.status === 'ASSIGNED' && showCar
      ? [...route, [carCoords.lat, carCoords.lng], ...approach]
      : route;
    drawTripPolyline(route, ride.routeSource !== 'osrm', bounds);
  }
  if (!showCar) return;

  const popup = document.createElement('div');
  popup.textContent = `${ride.driver.name} · ${ride.driver.vehicle} · ${ride.driver.plate}`;
  driverMarker = createDriverMapMarker([carCoords.lat, carCoords.lng], popup);

  if (ride.status === 'ASSIGNED') {
    const approachCoords =
      approach.length >= 2
        ? approach
        : [
            [carCoords.lat, carCoords.lng],
            [trip.pickup.lat, trip.pickup.lng]
          ];
    driverLine = L.polyline(approachCoords, {
      color: '#2563eb',
      weight: 3,
      dashArray: '5 6'
    }).addTo(map);
  }
}

function syncRideTrackerButtons(ride, isFinished) {
  const cancelBtn = getById('cancelActiveRide');
  const newRideBtn = getById('newRide');
  const authRole = typeof window !== 'undefined' ? window.__cloudrideAuthUser?.role : null;
  const canCustomerCancel = ['SEARCHING', 'ASSIGNED', 'ARRIVED'].includes(ride.status) || authRole === 'admin';
  if (cancelBtn) {
    cancelBtn.hidden = isFinished || !canCustomerCancel;
    cancelBtn.disabled = cancellingRide;
  }
  if (newRideBtn) {
    newRideBtn.hidden = !isFinished;
  }
}

function showRideResult(ride, trip, { focusResult = true } = {}) {
  const previous = activeRide?.ride;
  activeRide = { ride, trip };
  rememberRide(ride, trip);

  if (driverMarker) map?.removeLayer(driverMarker);
  if (driverLine) map?.removeLayer(driverLine);
  driverMarker = null;
  driverLine = null;

  const statusMeta = {
    SEARCHING: { icon: '…', tag: 'Đang tìm tài xế…', title: 'Chuyến đi đang chờ xác nhận' },
    ASSIGNED: { icon: '✓', tag: 'Đã có tài xế nhận chuyến', title: 'Tài xế đang di chuyển đến điểm đón' },
    ARRIVED: { icon: '●', tag: 'Tài xế đã đến điểm đón', title: 'Tài xế đang chờ bạn tại điểm đón' },
    IN_PROGRESS: { icon: '→', tag: 'Đang trong chuyến đi', title: 'Đang di chuyển tới điểm đến' },
    COMPLETED: { icon: '✓', tag: 'Hoàn thành chuyến', title: 'Chuyến đi đã hoàn thành' },
    CANCELLED: { icon: '✕', tag: 'Chuyến đi đã hủy', title: 'Chuyến đi đã bị hủy' }
  };
  const meta = statusMeta[ride.status] || statusMeta.SEARCHING;

  if (getById('rideCheckIcon')) getById('rideCheckIcon').textContent = meta.icon;
  getById('rideStatus').textContent = meta.tag;
  getById('rideHeading').textContent = meta.title;
  renderStepper(ride.status);

  getById('ridePassenger').textContent = trip.name;
  getById('rideId').textContent = ride.shortCode || 'CR-' + ride.id.slice(0, 6).toUpperCase();
  getById('rideFare').textContent = formatVnd(ride.fare);
  getById('rideDistance').textContent = formatKm(ride.distanceKm);
  if (getById('rideDuration')) {
    getById('rideDuration').textContent = (ride.durationMin || 1) + ' phút';
  }

  renderRideDriverOrSearching(ride);
  renderRidePaymentDetails(ride);
  appendRideRoute(getById('rideRoute'), trip);
  renderRideMapLayers(ride, trip, previous);

  // Thay thế Form đặt xe ở cột trái bằng Màn hình theo dõi chuyến
  bookingComplete = true;
  syncBookingButton();
  getById('bookingForm').hidden = true;
  getById('ride').hidden = false;

  const isFinished = ['COMPLETED', 'CANCELLED'].includes(ride.status);
  syncRideTrackerButtons(ride, isFinished);

  if (focusResult) getById('rideHeading').focus({ preventScroll: true });

  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cloudride:ride-updated', { detail: ride }));
  }

  if (isFinished && !ride.paymentSyncPending) stopRidePolling();
  else startRidePolling();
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
  getById('book').textContent = 'Xác nhận đặt xe';
  setQuoteState('idle');
}

function initPlaceSearch(kind) {
  const state = placeSearches[kind];
  const input = getById(kind + 'Search');

  const onInput = () => {
    if (booking) return;
    const query = input.value.trim();
    getById(kind + 'Clear').hidden = !input.value;

    const bias = searchBiasKey(kind);
    const continuing =
      query.length >= 2 &&
      query.length <= 160 &&
      (state.busy || state.timer !== null) &&
      state.bias === bias &&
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

  getById(kind + 'Clear').onclick = () => {
    if (booking) return;
    input.value = '';
    onInput();
    input.focus();
  };

  input.addEventListener('compositionstart', () => {
    state.composing = true;
    cancelPlaceSearch(kind);
  });
  input.addEventListener('compositionend', () => {
    state.composing = false;
    onInput();
  });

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
      if (state.activeIndex < 0) {
        state.activeIndex = event.key === 'ArrowDown' ? 0 : state.items.length - 1;
      } else {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        state.activeIndex = (state.activeIndex + step + state.items.length) % state.items.length;
      }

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
    const activeKey = preserveActive
      ? state.items[state.activeIndex]?.getAttribute('data-place-key')
      : null;
    const resultVersion = ++state.resultVersion;
    state.items = [];
    state.activeIndex = -1;

    getById(kind + 'Results').replaceChildren();
    input.setAttribute('aria-activedescendant', '');
    getById(kind + 'Results').hidden = !results.length;
    showSuggestionPanel(kind, !!results.length);

    if (!results.length) {
      searchStatus(kind, 'Không tìm thấy địa điểm cụ thể. Hãy nhập tên đường/địa điểm hoặc chọn trên bản đồ.');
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
        setMapSelectionMode(kind);
        selectTripPoint({ lat: result.lat, lng: result.lng }, result.label);
        if (pickup && destination) {
          map?.fitBounds([[pickup.lat, pickup.lng], [destination.lat, destination.lng]], {
            padding: [42, 42],
            maxZoom: 15
          });
        } else {
          map?.setView([result.lat, result.lng], 15);
        }
      };

      item.append(button);
      getById(kind + 'Results').append(item);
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
    const query = getById(kind + 'Search').value.trim();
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
    getById(state.button).disabled = true;
    getById(kind + 'SearchForm').setAttribute('aria-busy', 'true');
    searchStatus(kind, cached.results.length ? 'Đang cập nhật thêm gợi ý…' : `Đang tìm ${state.caption}…`);

    const params = new URLSearchParams({ q: query });
    const bias = kind === 'pickup' ? destination : pickup;
    if (bias) {
      params.set('lat', bias.lat);
      params.set('lng', bias.lng);
    }

    try {
      const data = await callApi('places?' + params, undefined, { signal: controller.signal });
      if (request !== state.request || booking) return;
      if (!Array.isArray(data?.results)) throw Error('Kết quả tìm kiếm không hợp lệ. Vui lòng thử lại.');

      const results = data.results.filter(validSuggestion).slice(0, 5);
      rememberSuggestions(query, biasKey, results);

      const current = input.value.trim();
      renderSuggestions(
        searchTextKey(current) === searchTextKey(query)
          ? results
          : cachedSuggestions(current, biasKey).results,
        request,
        true
      );
      if (searchTextKey(current) !== searchTextKey(query)) {
        searchStatus(kind, 'Đang cập nhật thêm gợi ý…');
      }
    } catch (error) {
      if (request !== state.request || booking) return;
      searchStatus(
        kind,
        state.items.length
          ? 'Chưa cập nhật được gợi ý mới. Bạn vẫn có thể chọn địa chỉ đang hiển thị.'
          : error.message,
        true
      );
    } finally {
      if (request === state.request) {
        state.controller = null;
        state.busy = false;
        getById(state.button).disabled = booking;
        getById(kind + 'SearchForm').setAttribute('aria-busy', 'false');
        showSuggestionLoading(kind, false);

        const current = input.value.trim();
        if (
          current.length >= 2 &&
          current.length <= 160 &&
          searchTextKey(current) !== searchTextKey(query) &&
          !cachedSuggestions(current, searchBiasKey(kind)).exact
        ) {
          scheduleSearch();
          showSuggestionLoading(kind, true);
        }
      }
    }
  }

  getById(kind + 'SearchForm').onsubmit = event => {
    event.preventDefault();
    return performSearch();
  };
}

initPlaceSearch('pickup');
initPlaceSearch('destination');

// ==================== 8. CHỌN ĐIỂM TRÊN BẢN ĐỒ, ĐỊNH VỊ & BÁO GIÁ OSRM ====================

function selectTripPoint(point, label = '') {
  // Khách có thể bấm vào bản đồ để xem đường trong lúc chờ xe.
  if (booking || (activeRide && !['COMPLETED', 'CANCELLED'].includes(activeRide.ride.status))) return;
  const kind = mode;
  cancelPointAddress(kind);
  clearRideResult();

  const latlng = [point.lat, point.lng];
  if (mode === 'pickup') {
    locationRequest++;
    cancelPlaceSearch('pickup');
    pickup = point;
    if (pickupMarker) map?.removeLayer(pickupMarker);
    pickupMarker = createTripMarker('pickup', latlng);

    getById('pickupSearch').value = label;
    getById('pickupClear').hidden = !label;
    searchStatus(
      'pickup',
      label ? 'Đã chọn điểm đón từ kết quả tìm kiếm.' : 'Đã chọn điểm đón trên bản đồ hoặc bằng định vị.'
    );
    setMapSelectionMode('destination');
  } else {
    cancelPlaceSearch('destination');
    destination = point;
    if (destinationMarker) map?.removeLayer(destinationMarker);
    destinationMarker = createTripMarker('destination', latlng);

    getById('destinationSearch').value = label;
    getById('destinationClear').hidden = !label;
    searchStatus('destination', label ? 'Đã chọn điểm đến từ kết quả tìm kiếm.' : 'Đã chọn điểm đến trên bản đồ.');
  }

  if (label) showPointDetails(kind, label);
  else resolvePointAddress(kind, point);

  showMessage();
  bookingFailed = false;
  getById('book').textContent = 'Xác nhận đặt xe';

  if (pickup && destination) {
    drawTripPolyline(
      [
        [pickup.lat, pickup.lng],
        [destination.lat, destination.lng]
      ],
      true
    );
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

  return callApi(
    'quote',
    { pickup: { ...pickup }, destination: { ...destination } },
    { signal: controller.signal, timeoutMs: API_TIMEOUT_MS }
  )
    .then(quote => {
      if (request !== quoteRequest) return;
      if (
        !quote ||
        !Number.isFinite(quote.fare) ||
        quote.fare < 0 ||
        !Number.isFinite(quote.distanceKm) ||
        quote.distanceKm < 0
      ) {
        throw apiError('response', 'Dữ liệu báo giá không hợp lệ.');
      }
      if (Array.isArray(quote.geometry) && quote.geometry.length >= 2) {
        drawTripPolyline(quote.geometry, quote.routeSource !== 'osrm');
      }
      setQuoteState('ready', quote);
    })
    .catch(error => {
      if (request !== quoteRequest) return;
      setQuoteState('error', undefined, quoteErrorMessage(error));
    })
    .finally(() => {
      if (quoteController === controller) quoteController = null;
    });
}

getById('retryQuote').onclick = () => {
  if (booking || (quoteState !== 'error' && currentQuote?.serviceable !== false)) return;
  return requestQuote();
};

map?.on('click', e => selectTripPoint({ lat: e.latlng.lat, lng: e.latlng.lng }));

function locateCurrentPickup({ silent = false } = {}) {
  if (booking) return;
  if (!navigator.geolocation) {
    if (!silent) {
      showMessage('Trình duyệt không hỗ trợ định vị. Bạn có thể nhập điểm đón hoặc chọn trên bản đồ.', 'location');
    }
    return;
  }

  const request = ++locationRequest;
  navigator.geolocation.getCurrentPosition(
    pos => {
      if (booking || bookingComplete || request !== locationRequest) return;
      if (silent && pickup) return;
      setMapSelectionMode('pickup');
      selectTripPoint({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      map?.setView([pos.coords.latitude, pos.coords.longitude], 15);
    },
    error => {
      if (silent || booking || request !== locationRequest) return;
      const reason =
        error?.code === 1
          ? 'Bạn chưa cho phép truy cập vị trí.'
          : error?.code === 3
            ? 'Định vị mất quá nhiều thời gian.'
            : 'Không lấy được vị trí hiện tại.';
      showMessage(reason + ' Bạn có thể nhập điểm đón hoặc chọn trên bản đồ.', 'location');
    },
    { timeout: 10000, maximumAge: 30000 }
  );
}

getById('locate').onclick = () => locateCurrentPickup({ silent: false });

// ==================== 9. GỬI YÊU CẦU ĐẶT XE, HỦY CHUYẾN & LÀM MỚI ====================

function requireLogin(text) {
  showMessage(text, 'auth');
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cloudride:require-login', { detail: { message: text } }));
  }
}

getById('book').onclick = async () => {
  if (booking || bookingComplete) return;
  showMessage();

  if (!pickup || !destination) {
    showMessage('Vui lòng chọn điểm đón và điểm đến từ gợi ý hoặc trên bản đồ.', 'form');
    return;
  }
  if (quoteState !== 'ready') {
    showMessage(
      quoteState === 'loading'
        ? 'Vui lòng chờ tính giá xong trước khi đặt xe.'
        : 'Vui lòng bấm “Tính lại giá” và chờ giá thành công trước khi đặt xe.',
      'form'
    );
    return;
  }
  if (currentQuote?.serviceable === false) return;

  // Bắt buộc đăng nhập: chưa có token thì mở hộp đăng nhập, giữ nguyên điểm đón/đến và báo giá
  const authUser = typeof window !== 'undefined' ? window.__cloudrideAuthUser : null;
  if (!getStoredAuthToken()) {
    requireLogin('Vui lòng đăng nhập tài khoản Khách hàng để xác nhận đặt xe.');
    return;
  }
  if (authUser && authUser.role && authUser.role !== 'customer') {
    showMessage('Chỉ tài khoản khách hàng mới được đặt chuyến.', 'auth');
    return;
  }

  const trip = {
    name: authUser?.name || 'Khách hàng',
    pickup: { ...pickup },
    destination: { ...destination },
    method: getById('method').value,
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
  const version = rideVersion;

  try {
    // Tên và chủ chuyến do server lấy từ token đăng nhập
    const ride = await callApi(
      'rides',
      {
        pickup: trip.pickup,
        destination: trip.destination,
        pickupAddress: usableAddress(trip.labels.pickup) || undefined,
        destinationAddress: usableAddress(trip.labels.destination) || undefined,
        method: trip.method,
        expectedFare: currentQuote.fare
      },
      { timeoutMs: API_TIMEOUT_MS }
    );
    if (version !== rideVersion) return;
    if (!isValidRideResponse(ride, trip)) {
      throw apiError('response', 'Thông tin chuyến đi chưa hợp lệ.');
    }
    trip.userId = ride.userId || authUser?.id || '';
    if (typeof ride.passengerName === 'string' && ride.passengerName.trim()) trip.name = ride.passengerName;
    showRideResult(ride, trip);
  } catch (err) {
    if (version !== rideVersion) return;
    if (err.code === 'NO_NEARBY_DRIVER') {
      setQuoteState('ready', { ...currentQuote, serviceable: false, nearbyDriverCount: 0, unserviceableReason: err.message });
    } else if (err.code === 'FARE_CHANGED') {
      setQuoteState('error', undefined, 'Giá chuyến đi đã thay đổi. Bấm “Tính lại giá” và kiểm tra trước khi xác nhận.');
    } else if (err.status === 401) {
      bookingFailed = false;
      requireLogin(bookingErrorMessage(err));
    } else {
      // Có thể máy chủ đã tạo chuyến nhưng phản hồi lần đầu bị mất.
      if (err.status === 409 && authUser?.id) {
        const restored = await restoreLastRide(authUser.id, { activeOnly: true });
        if (restored || activeTrip !== trip) return;
      }
      bookingFailed = true;
      showMessage(bookingErrorMessage(err), 'booking');
    }
  } finally {
    if (activeTrip === trip) {
      activeTrip = null;
      setBookingState(false);
    }
  }
};

if (getById('cancelActiveRide')) {
  getById('cancelActiveRide').onclick = async () => {
    if (!activeRide || booking || cancellingRide) return;
    const current = activeRide;
    const version = rideVersion;
    const btn = getById('cancelActiveRide');
    cancellingRide = true;
    btn.disabled = true;
    try {
      const updated = await callApi(
        'rides/' + encodeURIComponent(current.ride.id) + '/status',
        { status: 'CANCELLED' },
        { method: 'PATCH', timeoutMs: API_TIMEOUT_MS }
      );
      if (version !== rideVersion || activeRide?.ride.id !== current.ride.id) return;
      if (getById('rideUpdated')) getById('rideUpdated').textContent = '';
      showRideResult(updated, current.trip, { focusResult: false });
    } catch (err) {
      if (version !== rideVersion) return;
      alert(err.message);
    } finally {
      if (version === rideVersion) {
        cancellingRide = false;
        btn.disabled = false;
      }
    }
  };
}

function resetBooking({ focus = true } = {}) {
  if (booking) return;
  for (const kind of ['pickup', 'destination']) {
    cancelPlaceSearch(kind);
    clearPoint(kind);
    getById(kind + 'Search').value = '';
    getById(kind + 'Clear').hidden = true;
    searchStatus(kind, 'Nhập từ 2 ký tự để chọn ' + placeSearches[kind].caption + ' cho chuyến mới.');
  }
  setMapSelectionMode('pickup');
  getById('bookingForm').hidden = false;
  getById('ride').hidden = true;
  if (focus) getById('pickupSearch').focus();
}

getById('newRide').onclick = () => {
  if (bookingComplete) resetBooking();
};
getById('clearPoints').onclick = resetBooking;

// ==================== 10. KIỂM TRA DỮ LIỆU & KHÔI PHỤC CHUYẾN ====================

function isValidPoint(point) {
  return (
    point &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    Math.abs(point.lat) <= 90 &&
    Math.abs(point.lng) <= 180
  );
}

function isSamePoint(pointA, pointB) {
  return isValidPoint(pointA) && isValidPoint(pointB) && pointA.lat === pointB.lat && pointA.lng === pointB.lng;
}

function isValidRideResponse(ride, trip) {
  const validStatus = ['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(ride?.status);
  const needsDriver = !['SEARCHING', 'CANCELLED'].includes(ride?.status);
  // Khi Driver tạm ngừng, Ride vẫn trả mã tài xế và trạng thái chuyến.
  const missingProfile = ride?.driver === null && typeof ride.driverId === 'string' && ride.driverId.trim();
  const driverOk = !needsDriver || missingProfile
    ? true
    : isValidPoint(ride.driver) &&
      ['name', 'vehicle', 'plate'].every(key => typeof ride.driver[key] === 'string' && ride.driver[key].trim());

  return (
    ride &&
    typeof ride.id === 'string' &&
    Boolean(ride.id.trim()) &&
    Number.isFinite(ride.fare) &&
    ride.fare >= 0 &&
    Number.isFinite(ride.distanceKm) &&
    ride.distanceKm >= 0 &&
    validStatus &&
    driverOk &&
    ['cash', 'demo'].includes(ride.payment?.method) &&
    (!trip || ride.payment.method === trip.method)
  );
}

async function restoreLastRide(customerId, { activeOnly = false } = {}) {
  let savedId;
  let savedTrip;
  try {
    savedId = localStorage.getItem(STORAGE_KEY);
    savedTrip = JSON.parse(localStorage.getItem(TRIP_STORAGE_KEY) || 'null');
  } catch {
    // Bỏ qua lỗi đọc localStorage
  }
  // Chưa đăng nhập thì không khôi phục (API chuyến đi yêu cầu đăng nhập)
  if (activeOnly || (customerId && savedTrip?.userId && savedTrip.userId !== customerId)) savedId = null;
  if ((!savedId && !customerId) || !getStoredAuthToken()) return false;

  restoreController?.abort();
  const version = ++rideVersion;
  const controller = new AbortController();
  restoreController = controller;

  try {
    const options = { signal: controller.signal, timeoutMs: API_TIMEOUT_MS };
    let ride;
    if (savedId) {
      try {
        ride = await callApi('rides/' + encodeURIComponent(savedId), undefined, options);
      } catch (error) {
        if (!customerId || ![403, 404].includes(error.status) || version !== rideVersion) throw error;
        forgetSavedRide();
        savedId = null;
      }
    }
    // Chuyến ở máy này có thể đã kết thúc, còn chuyến mới được đặt từ thiết bị khác.
    if (customerId && (!ride || ['COMPLETED', 'CANCELLED'].includes(ride.status))) {
      const rides = await callApi('rides?userId=' + encodeURIComponent(customerId), undefined, options);
      const active = rides.find(r => r.userId === customerId && ['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS'].includes(r.status));
      if (active) {
        savedId = null;
        ride = active;
      }
      if (!ride) return false;
    }
    if (version !== rideVersion) return false;

    if (
      !isValidRideResponse(ride) ||
      (savedId && ride.id !== savedId) ||
      (customerId && ride.userId !== customerId) ||
      !isValidPoint(ride.pickup) ||
      !isValidPoint(ride.destination)
    ) {
      forgetSavedRide();
      return false;
    }

    const metadataMatches =
      savedTrip?.id === ride.id &&
      savedTrip.method === ride.payment.method &&
      isSamePoint(savedTrip.pickup, ride.pickup) &&
      isSamePoint(savedTrip.destination, ride.destination);

    if (pickupMarker) map?.removeLayer(pickupMarker);
    if (destinationMarker) map?.removeLayer(destinationMarker);
    pickup = { ...ride.pickup };
    destination = { ...ride.destination };
    const savedName = metadataMatches && typeof savedTrip.name === 'string' ? savedTrip.name.trim() : '';
    const authName = typeof window !== 'undefined' ? window.__cloudrideAuthUser?.name : '';
    const trip = {
      userId: (metadataMatches && savedTrip.userId) || ride.userId,
      name: (ride.passengerName || savedName || authName || 'Khách hàng').slice(0, 80),
      pickup: { ...pickup },
      destination: { ...destination },
      method: ride.payment.method,
      labels: {},
      addressVersions: {}
    };

    getById('method').value = trip.method;

    for (const kind of ['pickup', 'destination']) {
      cancelPointAddress(kind);
      const point = kind === 'pickup' ? pickup : destination;
      const marker = createTripMarker(kind, [point.lat, point.lng]);
      if (kind === 'pickup') pickupMarker = marker;
      else destinationMarker = marker;

      const savedLabel = metadataMatches ? savedTrip.labels?.[kind] : '';
      const label = usableAddress(ride[kind + 'Address']) || usableAddress(savedLabel);
      trip.addressVersions[kind] = pointDetails[kind].request;

      if (label) {
        showPointDetails(kind, label);
        getById(kind + 'Search').value = label;
        getById(kind + 'Clear').hidden = false;
      } else {
        resolvePointAddress(kind, point);
      }
      trip.labels[kind] = pointDetails[kind].label;
    }

    setQuoteState('ready', { fare: ride.fare, distanceKm: ride.distanceKm, durationMin: ride.durationMin });
    showRideResult(ride, trip, { focusResult: false });
    if (getById('rideUpdated')) {
      getById('rideUpdated').textContent = 'Đã khôi phục chuyến gần nhất từ máy chủ.';
    }
    return true;
  } catch (error) {
    if (version !== rideVersion) return false;
    if (error.kind === 'http' && [401, 403, 404].includes(error.status)) forgetSavedRide();
    else showMessage('Chưa tải được chuyến gần nhất. Bạn có thể tải lại trang để thử khôi phục.', 'restore');
    return false;
  } finally {
    if (restoreController === controller) restoreController = null;
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // Xóa dữ liệu chuyến của khách cũ trước khi chuyển tài khoản.
  let sessionUserId = window.__cloudrideAuthUser?.id;
  window.addEventListener('cloudride:auth-changed', event => {
    const user = event?.detail?.user || null;
    if (sessionUserId && sessionUserId !== user?.id) {
      activeTrip = null;
      setBookingState(false);
      resetBooking({ focus: false });
      getById('method').value = 'cash';
    }
    sessionUserId = user?.id;
    if (user) {
      if (messageSource === 'auth') showMessage();
      if (user.role === 'customer' && !bookingComplete && typeof window.location !== 'undefined') {
        restoreLastRide(user.id).then(restored => {
          if (!restored && window.__cloudrideAuthUser?.id === user.id && !pickup && !destination) {
            locateCurrentPickup({ silent: true });
          }
        });
      }
    }
    syncBookingButton();
  });

  window.addEventListener('cloudride:tab-shown', event => {
    if (event?.detail === 'book' && map && typeof map.invalidateSize === 'function') {
      const refreshMap = () => {
        if (!map) return;
        map.invalidateSize();
        if (!pickup && !destination && typeof map.setView === 'function') {
          map.setView([10.7769, 106.7009], 13, { animate: false });
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          refreshMap();
          setTimeout(refreshMap, 80);
        });
      } else {
        refreshMap();
      }
    }
  });
}

setQuoteState('idle');
setBookingState(false);
// Nếu Portal chưa xác nhận phiên, chờ sự kiện auth-changed để tránh tải trùng chuyến.
if (typeof window !== 'undefined' && window.__cloudrideAuthUser?.role === 'customer') restoreLastRide();
