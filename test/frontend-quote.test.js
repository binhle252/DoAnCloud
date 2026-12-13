const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const publicDir = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup({
  respectAbort = true,
  storage = new Map(),
  persistent = new Map(),
  mapAvailable = true,
  authenticated = true,
  authUser = { id: 'user1', name: 'Khôi', role: 'customer' },
  authToken = 'test-customer-token'
} = {}) {
  const createElement = () => ({
    ownText: '', value: '', disabled: false, hidden: true,
    get textContent() { return this.ownText + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); },
    set textContent(value) { this.ownText = String(value); this.children = []; },
    attributes: {}, listeners: {}, children: [], dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(key, value) { this.attributes[key] = value; },
    getAttribute(key) { return this.attributes[key] ?? null; },
    addEventListener(event, handler) { this.listeners[event] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.ownText = ''; this.children = children; },
    focus() { this.listeners.focus?.(); }
  });
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)]
    .map(match => [match[1], createElement()]));
  const findChild = (node, id) => node.id === id ? node : node.children?.map(child => findChild(child, id)).find(Boolean);
  const find = id => elements.get(id) || findChild(elements.get('tabDriver'), id);
  const get = id => {
    const element = find(id);
    assert.ok(element, `HTML contains #${id}`);
    return element;
  };
  get('method').value = 'cash';
  const pending = [];
  const reverseRequests = [];
  const healthRequests = [];
  const timers = new Map();
  const intervals = new Map();
  let clock = 0;
  let nextTimer = 0;
  const locations = [];
  const mapCalls = { bounds: [], views: [], removed: [] };
  const markers = [];
  const windowListeners = new Map();
  const events = [];
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const mockWindow = {
    __cloudrideAuthToken: authenticated ? authToken : '',
    __cloudrideAuthUser: authenticated ? authUser : null,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      events.push(ev);
      for (const fn of windowListeners.get(ev.type) || []) fn(ev);
      return true;
    }
  };
  const layer = () => ({
    addTo() { return this; },
    bindPopup(content) { this.popup = content; return this; },
    bindTooltip(content) { this.tooltip = content; return this; },
    setPopupContent(content) { this.popup = content; return this; },
    setTooltipContent(content) { this.tooltip = content; return this; }
  });
  let mapClick;
  const map = {
    setView(...args) { mapCalls.views.push(args); return this; },
    invalidateSize() {},
    removeLayer(item) { mapCalls.removed.push(item); },
    fitBounds(points) { mapCalls.bounds.push(JSON.parse(JSON.stringify(points))); },
    on(event, handler) { if (event === 'click') mapClick = handler; }
  };
  const context = vm.createContext({
    window: mockWindow,
    CustomEvent: MockCustomEvent,
    document: { getElementById: get, createElement, createTextNode: text => text },
    L: mapAvailable ? { map: () => map, tileLayer: layer,
      circleMarker: () => { const marker = layer(); markers.push(marker); return marker; }, polyline: layer } : undefined,
    Intl, AbortController, URLSearchParams, Date: class extends Date { static now() { return clock; } },
    localStorage: { getItem: key => persistent.get(key) ?? null, setItem: (key, value) => persistent.set(key, value), removeItem: key => persistent.delete(key) },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    setTimeout: (fn, delay) => {
      const id = ++nextTimer;
      timers.set(id, { fn, at: clock + delay });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    setInterval: fn => { const id = ++nextTimer; intervals.set(id, fn); return id; },
    clearInterval: id => intervals.delete(id),
    navigator: { geolocation: {
      getCurrentPosition(success, error, options) { locations.push({ success, error, options }); }
    } },
    fetch: (url, options) => new Promise((resolve, reject) => {
      const signal = options.signal;
      const requests = url === '/api/health' ? healthRequests : url.startsWith('/api/places/reverse?') ? reverseRequests : pending;
      requests.push({ url, headers: options?.headers || {}, keepalive: options.keepalive,
        body: options.body ? JSON.parse(options.body) : undefined, signal, reject,
        reply: (data, status = 200) => resolve({ ok: status < 400, status, json: async () => data }),
        invalidJson: (status = 200) => resolve({ ok: status < 400, status, json: async () => { throw SyntaxError('Unexpected token <'); } }) });
      if (respectAbort && signal) {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }
    })
  });
  vm.runInContext(script, context);
  return {
    get, pending, reverseRequests, healthRequests, markers, locations, mapCalls, events, mockWindow, intervals,
    startPortal() {
      const tabs = ['book', 'history', 'driver', 'admin'].map(tab => {
        const button = get(tab + 'TabBtn');
        button.dataset.tab = tab;
        return button;
      });
      context.document.getElementById = find;
      context.document.querySelectorAll = selector => selector === '#portalTabs .tab-btn' ? tabs : [];
      context.requestAnimationFrame = fn => fn();
      mockWindow.location = { pathname: '/' };
      vm.runInContext(fs.readFileSync(path.join(publicDir, 'portal.js'), 'utf8'), context);
    },
    async advance(ms) {
      const end = clock + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        clock = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await flush();
      }
      clock = end;
      await flush();
    },
    key(key, kind = 'destination') {
      let prevented = false;
      get(kind + 'Search').listeners.keydown({ key, preventDefault() { prevented = true; } });
      return prevented;
    },
    login(user = { id: 'user1', name: 'Khôi', role: 'customer' }, token = 'test-customer-token') {
      mockWindow.__cloudrideAuthUser = user;
      mockWindow.__cloudrideAuthToken = token;
      if (token) storage.set('cloudride_auth_token_v1', token);
      mockWindow.dispatchEvent(new MockCustomEvent('cloudride:auth-changed', { detail: { user } }));
    },
    logout() {
      mockWindow.__cloudrideAuthUser = null;
      mockWindow.__cloudrideAuthToken = '';
      storage.delete('cloudride_auth_token_v1');
      mockWindow.dispatchEvent(new MockCustomEvent('cloudride:auth-changed', { detail: { user: null } }));
    },
    searchText(value, kind = 'destination') { get(kind + 'Search').value = value; get(kind + 'Search').listeners.input(); },
    search(kind = 'destination') { return get(kind + 'SearchForm').onsubmit({ preventDefault() {} }); },
    point(lat = 10.79, lng = 106.71) { mapClick({ latlng: { lat, lng } }); },
    selectTrip() { this.point(10.7769, 106.7009); this.point(); }
  };
}

test('booking requires both points and a successful quote, and remains clickable before login', async () => {
  const ui = setup({ authenticated: false });
  assert.equal(ui.get('book').disabled, true);
  ui.point(10.7769, 106.7009);
  assert.equal(ui.pending.length, 0);
  assert.equal(ui.get('book').disabled, true);
  ui.point();
  assert.equal(ui.pending.length, 1);
  assert.equal(ui.get('fareEstimate').attributes['aria-busy'], 'true');
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.equal(ui.get('book').disabled, false);
});

test('changing a point clears the old quote and blocks booking until the new quote', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.equal(ui.get('fare').textContent, '28.000 ₫');
  ui.point(10.81, 106.72);
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('distance').textContent, '— km');
  assert.equal(ui.get('book').disabled, true);
  assert.match(ui.get('quoteStatus').textContent, /Đang tìm tuyến đường/);
  await ui.get('book').onclick();
  assert.equal(ui.pending.length, 2, 'no booking request while quote is pending');
  ui.pending[1].reply({ fare: 35000, distanceKm: 3.1 });
  await flush();
  assert.equal(ui.get('fare').textContent, '35.000 ₫');
  assert.equal(ui.get('book').disabled, false);
  assert.equal(ui.get('fareEstimate').attributes['aria-busy'], 'false');
});

test('quote failure stays blocked and selecting a point allows recovery', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({ error: 'Dịch vụ đang bận' }, 502);
  await flush();
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('message').textContent, '');
  assert.match(ui.get('quoteStatus').textContent, /Dịch vụ tính giá tạm thời gián đoạn/);
  assert.equal(ui.get('retryQuote').hidden, false);
  ui.point();
  assert.equal(ui.get('message').textContent, '');
  ui.pending[1].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.equal(ui.get('book').disabled, false);
});

test('an obsolete quote response or error cannot change the latest quote state', async () => {
  for (const oldResult of ['success', 'error']) {
    // Model a response that has already reached the client and cannot be cancelled.
    const ui = setup({ respectAbort: false });
    ui.selectTrip();
    ui.point(10.82, 106.74);
    ui.pending[1].reply({ fare: 42000, distanceKm: 4.2 });
    await flush();
    if (oldResult === 'success') ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
    else ui.pending[0].reject(Error('Old request failed'));
    await flush();
    assert.equal(ui.get('fare').textContent, '42.000 ₫');
    assert.equal(ui.get('message').textContent, '');
    assert.equal(ui.get('book').disabled, false);
  }
});

test('invalid quote data never enables booking', async () => {
  for (const data of [null, {}, { fare: -1, distanceKm: 2 },
    { fare: '28000', distanceKm: 2 }, { fare: 28000, distanceKm: -1 }]) {
    const ui = setup();
    ui.selectTrip();
    ui.pending[0].reply(data);
    await flush();
    assert.equal(ui.get('book').disabled, true);
    assert.equal(ui.get('fare').textContent, '— ₫');
    assert.match(ui.get('quoteStatus').textContent, /báo giá không hợp lệ/);
  }
});

test('booking locks trip controls and ignores map changes and duplicate confirmation', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  const booking = ui.get('book').onclick();
  assert.equal(ui.pending[1].url, '/api/rides');
  assert.equal(ui.pending[1].headers.authorization, 'Bearer test-customer-token');
  assert.notEqual(ui.pending[1].signal, ui.pending[0].signal, 'quote cancellation is not shared with booking');
  assert.equal(ui.pending[1].signal.aborted, false);
  for (const id of ['method', 'choosePickup', 'chooseDestination', 'locate', 'book', 'pickupSearch', 'searchPickup', 'destinationSearch', 'searchDestination']) {
    assert.equal(ui.get(id).disabled, true, `${id} is locked during booking`);
  }
  assert.equal(ui.get('bookingForm').attributes['aria-busy'], 'true');
  const pickupLabel = ui.get('pickupLabel').textContent;
  const destinationLabel = ui.get('destinationLabel').textContent;
  ui.get('choosePickup').onclick();
  ui.point(10.82, 106.74);
  ui.get('locate').onclick();
  assert.equal(ui.get('pickupLabel').textContent, pickupLabel);
  assert.equal(ui.get('destinationLabel').textContent, destinationLabel);
  assert.equal(ui.locations.length, 0);
  assert.equal(ui.get('book').disabled, true);
  await ui.get('book').onclick();
  assert.equal(ui.pending.length, 2, 'neither map changes nor duplicate confirmation send requests');
  ui.pending[1].reject(Error('Booking failed'));
  await booking;
  assert.equal(ui.get('book').disabled, false);
});

async function readyTrip(ui, method = 'cash') {
  ui.get('method').value = method;
  ui.selectTrip();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
}

function rideResult(method = 'cash') {
  return {
    id: 'ride-12345678', shortCode: 'CR-RIDE12', userId: 'user1', passengerName: 'Khôi',
    fare: 28000, distanceKm: 2.2, durationMin: 6, status: 'ASSIGNED',
    driver: { id: 'd1', name: 'Tài xế mẫu', vehicle: 'Honda', plate: '59-A1', lat: 10.78, lng: 106.69 },
    payment: { method, status: method === 'cash' ? 'PENDING' : 'AUTHORIZED' }
  };
}

test('cash and demo bookings send the confirmed selection and render the same trip', async () => {
  for (const method of ['cash', 'demo']) {
    const ui = setup();
    await readyTrip(ui, method);
    const booking = ui.get('book').onclick();
    assert.deepEqual(ui.pending[1].body, {
      pickup: { lat: 10.7769, lng: 106.7009 },
      destination: { lat: 10.79, lng: 106.71 }, method, expectedFare: 28000
    });
    assert.equal(ui.pending[1].headers.authorization, 'Bearer test-customer-token');
    // Even an external change to disabled DOM controls cannot change the submitted trip.
    ui.get('method').value = method === 'cash' ? 'demo' : 'cash';
    ui.get('choosePickup').onclick();
    ui.point(11, 107);
    for (const id of ['method', 'choosePickup', 'chooseDestination', 'locate', 'book']) {
      assert.equal(ui.get(id).disabled, true, `${id} stays locked until the ride returns`);
    }
    ui.pending[1].reply(rideResult(method));
    await booking;
    assert.equal(ui.get('ride').hidden, false);
    assert.deepEqual(ui.mapCalls.bounds.at(-1), [
      [10.7769, 106.7009], [10.79, 106.71], [10.78, 106.69]
    ]);
    assert.match(ui.get('ridePaymentStatus').textContent, method === 'cash' ? /Chưa thanh toán/ : /Đang giữ tiền tạm/);
    for (const id of ['method', 'choosePickup', 'chooseDestination', 'locate']) {
      assert.equal(ui.get(id).disabled, false, `${id} is available after success`);
    }
    assert.equal(ui.get('bookingForm').attributes['aria-busy'], 'false');
    assert.equal(ui.get('bookingForm').hidden, true);
    assert.equal(ui.get('ride').hidden, false);
    assert.equal(ui.get('book').disabled, true);
  }
});

test('controls are restored after ride creation fails', async () => {
  const ui = setup();
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  ui.pending[1].reply({ error: 'Cannot book ride' }, 502);
  await booking;
  for (const id of ['method', 'choosePickup', 'chooseDestination', 'locate', 'book']) {
    assert.equal(ui.get(id).disabled, false, `${id} is available after rides fails`);
  }
  assert.equal(ui.get('bookingForm').attributes['aria-busy'], 'false');
  assert.doesNotMatch(ui.get('message').textContent, /Cannot/);
  assert.match(ui.get('message').textContent, /chưa được xác nhận/);
  assert.equal(ui.get('book').textContent, 'Thử đặt xe lại');
  assert.equal(ui.get('message').hidden, false);
  ui.point(10.82, 106.74);
  assert.equal(ui.pending.at(-1).url, '/api/quote', 'a new trip can be selected after failure');
});

test('a geolocation result started before booking cannot change the confirmed trip', async () => {
  for (const timing of ['during', 'after']) {
    for (const result of ['success', 'error']) {
      const ui = setup();
      await readyTrip(ui);
      ui.get('locate').onclick();
      const oldLocation = ui.locations[0];
      const pickupLabel = ui.get('pickupLabel').textContent;
      const booking = ui.get('book').onclick();
      if (timing === 'after') {
        ui.pending[1].reply(rideResult());
        await booking;
      }
      if (result === 'success') oldLocation.success({ coords: { latitude: 11, longitude: 107 } });
      else oldLocation.error();
      assert.equal(ui.get('pickupLabel').textContent, pickupLabel);
      assert.equal(ui.pending.length, 2, 'the late geolocation does not request a new quote');
      assert.equal(ui.mapCalls.views.length, 1, 'the map does not jump to the late location');
      assert.equal(ui.get('message').textContent, '');
      assert.deepEqual(ui.pending[1].body.pickup, { lat: 10.7769, lng: 106.7009 });
      if (timing === 'during') {
        ui.pending[1].reply(rideResult());
        await booking;
      }
    }
  }
});

test('new geolocation works after booking failure while the old callback stays invalid', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.get('locate').onclick();
  const booking = ui.get('book').onclick();
  ui.pending[1].reject(Error('Network failed'));
  await booking;
  ui.locations[0].success({ coords: { latitude: 11, longitude: 107 } });
  assert.equal(ui.pending.length, 2);
  ui.get('locate').onclick();
  ui.locations[1].success({ coords: { latitude: 10.8, longitude: 106.72 } });
  assert.equal(ui.get('pickupLabel').attributes.title, '10.80000, 106.72000');
  assert.equal(ui.pending[2].url, '/api/quote');
  assert.deepEqual(ui.pending[2].body.pickup, { lat: 10.8, lng: 106.72 });
  assert.equal(ui.get('book').disabled, true, 'a new quote is required for the new location');
});

test('selecting new points aborts the old quote without showing a cancellation error', async () => {
  const ui = setup();
  ui.selectTrip();
  const oldRequest = ui.pending[0];
  assert.equal(oldRequest.signal.aborted, false);
  ui.point(10.82, 106.74);
  assert.equal(oldRequest.signal.aborted, true);
  assert.equal(ui.pending[1].signal.aborted, false);
  await flush();
  assert.equal(ui.get('message').textContent, '');
  assert.match(ui.get('quoteStatus').textContent, /Đang tìm tuyến đường/);
  assert.equal(ui.get('book').disabled, true);
  ui.pending[1].reply({ fare: 42000, distanceKm: 4.2 });
  await flush();
  assert.equal(ui.get('fare').textContent, '42.000 ₫');
  assert.equal(ui.get('book').disabled, false);
});

test('old replies cannot release the booking button while the latest quote is pending', async () => {
  for (const oldResult of ['success', 'error']) {
    const ui = setup({ respectAbort: false });
    ui.selectTrip();
    ui.point(10.82, 106.74);
    if (oldResult === 'success') ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
    else ui.pending[0].reject(Error('Old request failed'));
    await flush();
    assert.equal(ui.get('fare').textContent, '— ₫');
    assert.equal(ui.get('message').textContent, '');
    assert.equal(ui.get('fareEstimate').attributes['aria-busy'], 'true');
    assert.equal(ui.get('book').disabled, true);
    ui.pending[1].reply({ fare: 42000, distanceKm: 4.2 });
    await flush();
    assert.equal(ui.get('fare').textContent, '42.000 ₫');
  }
});

test('an obsolete success cannot hide the latest quote failure', async () => {
  const ui = setup({ respectAbort: false });
  ui.selectTrip();
  ui.point(10.82, 106.74);
  ui.pending[1].reply({ error: 'Latest quote unavailable' }, 502);
  await flush();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.match(ui.get('quoteStatus').textContent, /Dịch vụ tính giá tạm thời gián đoạn/);
  assert.equal(ui.get('retryQuote').hidden, false);
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('book').disabled, true);
});

test('settling an older request cannot prevent cancellation of the current request', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.point(10.81, 106.73);
  await flush();
  ui.point(10.82, 106.74);
  assert.equal(ui.pending[1].signal.aborted, true);
  assert.equal(ui.pending[2].signal.aborted, false);
  await flush();
  assert.equal(ui.get('message').textContent, '');
  ui.pending[2].reply({ fare: 42000, distanceKm: 4.2 });
  await flush();
  assert.equal(ui.get('fare').textContent, '42.000 ₫');
  assert.equal(ui.get('book').disabled, false);
});

const place = {
  name: 'Chợ Bến Thành', address: 'Bến Thành, Thành phố Hồ Chí Minh',
  label: 'Chợ Bến Thành, Bến Thành, Thành phố Hồ Chí Minh', lat: 10.77253, lng: 106.69804
};
const firstResult = (ui, kind = 'destination') => ui.get(kind + 'Results').children[0].children[0];

test('typing a destination invalidates the old point and quote before querying suggestions', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.searchText('Chợ Bến Thành');
  assert.equal(ui.pending.length, 1);
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('destinationLabel').textContent, 'Chưa chọn điểm đến');
  const search = ui.search();
  const url = new URL(ui.pending[1].url, 'http://localhost');
  assert.equal(url.pathname, '/api/places');
  assert.equal(url.searchParams.get('q'), 'Chợ Bến Thành');
  assert.equal(url.searchParams.get('lat'), '10.7769');
  assert.equal(ui.pending[1].body, undefined);
  ui.pending[1].reply({ results: [place] });
  await search;
  assert.equal(ui.get('book').disabled, true, 'showing results does not select a point');
  firstResult(ui).onclick();
  assert.equal(ui.get('destinationLabel').textContent, place.label);
  assert.equal(ui.pending[2].url, '/api/quote');
  assert.deepEqual(ui.pending[2].body.destination, { lat: place.lat, lng: place.lng });
  ui.pending[2].reply({ fare: 18000, distanceKm: 0.7 });
  await flush();
  assert.equal(ui.get('fare').textContent, '18.000 ₫');
  assert.equal(ui.get('book').disabled, false);
});

test('a destination can be searched before choosing a pickup, then quoted once a pickup is chosen', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến Thành');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  firstResult(ui).onclick();
  assert.equal(ui.pending.length, 1);
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('destinationSearch').value, place.label);
  assert.equal(ui.get('destinationResults').hidden, true);
  ui.get('choosePickup').onclick();
  ui.point(10.7769, 106.7009);
  assert.equal(ui.pending[1].url, '/api/quote');
  assert.deepEqual(ui.pending[1].body.destination, { lat: place.lat, lng: place.lng });
});

test('editing the search cancels the old query and ignores its late results or error', async () => {
  for (const response of ['results', 'error']) {
    const ui = setup({ respectAbort: false });
    ui.searchText('Chợ Bến Thành');
    const oldSearch = ui.search();
    ui.searchText('Dinh Độc Lập');
    assert.equal(ui.pending[0].signal.aborted, true);
    const newSearch = ui.search();
    ui.pending[1].reply({ results: [{ ...place, name: 'Dinh Độc Lập', label: 'Dinh Độc Lập, Hồ Chí Minh' }] });
    await newSearch;
    if (response === 'results') ui.pending[0].reply({ results: [place] });
    else ui.pending[0].reject(Error('Old search failed'));
    await oldSearch;
    assert.equal(firstResult(ui).children[0].textContent, 'Dinh Độc Lập');
    assert.match(ui.get('destinationSearchStatus').textContent, /Tìm thấy 1/);
  }
});

test('empty results and search failures allow retry without enabling booking', async () => {
  for (const response of ['empty', 'error']) {
    const ui = setup();
    await readyTrip(ui);
    ui.searchText('Địa điểm không rõ');
    const search = ui.search();
    if (response === 'empty') ui.pending[1].reply({ results: [] });
    else ui.pending[1].reply({ error: 'Chưa kết nối được tìm kiếm' }, 502);
    await search;
    assert.equal(ui.get('book').disabled, true);
    assert.equal(ui.get('searchDestination').disabled, false);
    assert.equal(ui.get('destinationResults').hidden, true);
    assert.match(ui.get('destinationSearchStatus').textContent, response === 'empty' ? /Không tìm thấy/ : /Chưa kết nối/);
    ui.searchText('Chợ Bến Thành');
    const retry = ui.search();
    ui.pending[2].reply({ results: [place] });
    await retry;
    assert.equal(ui.get('destinationResults').hidden, false);
  }
});

test('manual map selection cancels a pending search and replaces a searched destination', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Chợ Bến Thành');
  const search = ui.search();
  ui.get('chooseDestination').onclick();
  ui.point(10.8, 106.72);
  ui.pending[0].reply({ results: [place] });
  await search;
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.equal(ui.get('destinationSearch').value, '');
  assert.equal(ui.get('destinationLabel').attributes.title, '10.80000, 106.72000');
});

test('old result buttons cannot select a place after editing or during booking', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.searchText('Chợ Bến Thành');
  const search = ui.search();
  ui.pending[1].reply({ results: [place] });
  await search;
  const oldButton = firstResult(ui);
  ui.searchText('Địa chỉ mới');
  oldButton.onclick();
  assert.equal(ui.pending.length, 2);
  assert.equal(ui.get('destinationLabel').textContent, 'Chưa chọn điểm đến');
  ui.point();
  ui.pending[2].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  const booking = ui.get('book').onclick();
  const count = ui.pending.length;
  oldButton.onclick();
  await ui.search();
  assert.equal(ui.pending.length, count);
  assert.equal(ui.get('destinationSearch').disabled, true);
  assert.equal(ui.get('searchDestination').disabled, true);
  ui.pending[3].reject(Error('Booking failed'));
  await booking;
  assert.equal(ui.get('destinationSearch').disabled, false);
  assert.equal(ui.get('searchDestination').disabled, false);
});

test('short input does not query the provider and result labels are rendered as text', async () => {
  const ui = setup();
  ui.searchText('a');
  await ui.search();
  assert.equal(ui.pending.length, 0);
  assert.match(ui.get('destinationSearchStatus').textContent, /2 đến 160/);
  ui.searchText('Địa danh');
  const search = ui.search();
  const name = '<img src=x onerror=alert(1)>';
  ui.pending[0].reply({ results: [{ ...place, name }] });
  await search;
  assert.equal(firstResult(ui).children[0].textContent, name);
});

const pickupPlace = {
  name: 'Điểm đón mẫu', address: 'Phường Bến Thành, Thành phố Hồ Chí Minh',
  label: 'Điểm đón mẫu, Phường Bến Thành, Thành phố Hồ Chí Minh', lat: 10.78, lng: 106.69
};

test('editing and searching pickup preserves the destination and recalculates the quote', async () => {
  const ui = setup();
  await readyTrip(ui);
  const destinationLabel = ui.get('destinationLabel').textContent;
  ui.searchText('Điểm đón mẫu', 'pickup');
  assert.equal(ui.get('pickupLabel').textContent, 'Chưa chọn điểm đón');
  assert.equal(ui.get('destinationLabel').textContent, destinationLabel);
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.pending.length, 1, 'typing does not send a lookup');
  const search = ui.search('pickup');
  const url = new URL(ui.pending[1].url, 'http://localhost');
  assert.equal(url.searchParams.get('lat'), '10.79', 'pickup search is biased to the selected destination');
  ui.pending[1].reply({ results: [pickupPlace] });
  await search;
  firstResult(ui, 'pickup').onclick();
  assert.equal(ui.get('pickupLabel').textContent, pickupPlace.label);
  assert.deepEqual(ui.pending[2].body, {
    pickup: { lat: pickupPlace.lat, lng: pickupPlace.lng },
    destination: { lat: 10.79, lng: 106.71 }
  });
  ui.pending[2].reply({ fare: 32000, distanceKm: 2.8 });
  await flush();
  assert.equal(ui.get('fare').textContent, '32.000 ₫');
  assert.equal(ui.get('book').disabled, false);
});

test('both endpoints can be entered in either order and the selected coordinates are booked', async () => {
  for (const order of [['pickup', 'destination'], ['destination', 'pickup']]) {
    const ui = setup();
    for (const kind of order) {
      const result = kind === 'pickup' ? pickupPlace : place;
      ui.searchText(result.name, kind);
      const search = ui.search(kind);
      ui.pending.at(-1).reply({ results: [result] });
      await search;
      firstResult(ui, kind).onclick();
    }
    assert.equal(ui.pending.at(-1).url, '/api/quote');
    ui.pending.at(-1).reply({ fare: 28000, distanceKm: 2.2 });
    await flush();
    const booking = ui.get('book').onclick();
    assert.deepEqual(ui.pending.at(-1).body, {
      pickup: { lat: pickupPlace.lat, lng: pickupPlace.lng },
      pickupAddress: pickupPlace.label, destinationAddress: place.label,
      destination: { lat: place.lat, lng: place.lng }, method: 'cash', expectedFare: 28000
    });
    assert.equal(ui.get('pickupSearch').disabled, true);
    assert.equal(ui.get('searchPickup').disabled, true);
    ui.pending.at(-1).reply(rideResult());
    await booking;
    assert.equal(ui.get('pickupSearch').disabled, false);
    assert.equal(ui.get('searchPickup').disabled, false);
  }
});

test('pickup and destination lookups maintain separate result lists and cancellation', async () => {
  const ui = setup();
  ui.searchText('Điểm đón mẫu', 'pickup');
  const pickupSearch = ui.search('pickup');
  ui.searchText('Chợ Bến Thành');
  const destinationSearch = ui.search();
  assert.equal(ui.pending[0].signal.aborted, false);
  ui.pending[1].reply({ results: [place] });
  await destinationSearch;
  firstResult(ui).onclick();
  assert.equal(ui.pending[0].signal.aborted, false);
  ui.pending[0].reply({ results: [pickupPlace] });
  await pickupSearch;
  assert.equal(ui.get('destinationLabel').textContent, place.label);
  assert.equal(firstResult(ui, 'pickup').children[0].textContent, pickupPlace.name);
  firstResult(ui, 'pickup').onclick();
  assert.deepEqual(ui.pending[2].body.destination, { lat: place.lat, lng: place.lng });
});

test('late geolocation cannot overwrite an entered pickup and a new geolocation can replace it', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.get('locate').onclick();
  ui.searchText('Điểm đón mẫu', 'pickup');
  const search = ui.search('pickup');
  ui.pending[1].reply({ results: [pickupPlace] });
  await search;
  firstResult(ui, 'pickup').onclick();
  const requests = ui.pending.length;
  ui.locations[0].success({ coords: { latitude: 11, longitude: 107 } });
  ui.locations[0].error();
  assert.equal(ui.get('pickupLabel').textContent, pickupPlace.label);
  assert.equal(ui.pending.length, requests);
  assert.equal(ui.get('message').textContent, '');
  ui.get('locate').onclick();
  ui.locations[1].success({ coords: { latitude: 10.8, longitude: 106.72 } });
  assert.equal(ui.get('pickupSearch').value, '');
  assert.equal(ui.get('pickupLabel').attributes.title, '10.80000, 106.72000');
  assert.deepEqual(ui.pending.at(-1).body.pickup, { lat: 10.8, lng: 106.72 });
});

test('manual pickup selection cancels the old lookup and ignores its late results', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Điểm đón mẫu', 'pickup');
  const search = ui.search('pickup');
  ui.get('choosePickup').onclick();
  ui.point(10.8, 106.72);
  assert.equal(ui.pending[0].signal.aborted, true);
  ui.pending[0].reply({ results: [pickupPlace] });
  await search;
  assert.equal(ui.get('pickupResults').hidden, true);
  assert.equal(ui.get('pickupSearch').value, '');
  assert.equal(ui.get('pickupLabel').attributes.title, '10.80000, 106.72000');
});

test('failed or empty pickup search preserves the destination and keeps booking blocked', async () => {
  for (const response of ['empty', 'error']) {
    const ui = setup();
    await readyTrip(ui);
    const destinationLabel = ui.get('destinationLabel').textContent;
    ui.searchText('Địa chỉ chưa rõ', 'pickup');
    const search = ui.search('pickup');
    if (response === 'empty') ui.pending[1].reply({ results: [] });
    else ui.pending[1].reply({ error: 'Chưa kết nối được tìm kiếm' }, 502);
    await search;
    assert.equal(ui.get('destinationLabel').textContent, destinationLabel);
    assert.equal(ui.get('pickupLabel').textContent, 'Chưa chọn điểm đón');
    assert.equal(ui.get('book').disabled, true);
    assert.equal(ui.get('searchPickup').disabled, false);
    assert.equal(ui.get('pickupResults').hidden, true);
  }
});

test('map selections resolve readable names and marker labels without changing their coordinates', async () => {
  const ui = setup();
  ui.selectTrip();
  assert.match(ui.get('pickupLabel').textContent, /Đang xác định/);
  assert.equal(ui.reverseRequests.length, 2);
  ui.reverseRequests[0].reply({ results: [pickupPlace] });
  ui.reverseRequests[1].reply({ results: [place] });
  await flush();
  assert.equal(ui.get('pickupLabel').textContent, 'Gần ' + pickupPlace.label);
  assert.equal(ui.get('destinationLabel').textContent, 'Gần ' + place.label);
  assert.match(ui.markers[0].tooltip.textContent, /Đón: Gần Điểm đón mẫu/);
  assert.match(ui.markers[1].tooltip.textContent, /Đến: Gần Chợ Bến Thành/);
  assert.equal(ui.get('pickupSearch').value, pickupPlace.label);
  assert.equal(ui.get('destinationSearch').value, place.label);
  assert.equal(ui.pending.length, 1, 'address updates do not request a different quote');
  assert.deepEqual(ui.pending[0].body, {
    pickup: { lat: 10.7769, lng: 106.7009 }, destination: { lat: 10.79, lng: 106.71 }
  });
});

test('address lookup failure or missing address keeps the selected point and valid quote usable', async () => {
  for (const outcome of ['empty', 'error']) {
    const ui = setup();
    await readyTrip(ui);
    if (outcome === 'empty') ui.reverseRequests[0].reply({ results: [] });
    else ui.reverseRequests[0].reject(Error('Address lookup unavailable'));
    await flush();
    assert.equal(ui.get('pickupLabel').textContent, 'Vị trí đã chọn trên bản đồ');
    assert.match(ui.get('pickupAddressNote').textContent, /Chưa tìm được địa chỉ/);
    assert.equal(ui.get('book').disabled, false);
    assert.equal(ui.get('fare').textContent, '28.000 ₫');
  }
});

test('late address responses never overwrite a newer selected point', async () => {
  const ui = setup({ respectAbort: false });
  ui.point(10.77, 106.7);
  ui.get('choosePickup').onclick();
  ui.point(10.8, 106.72);
  assert.equal(ui.reverseRequests[0].signal.aborted, true);
  ui.reverseRequests[0].reply({ results: [place] });
  await flush();
  assert.match(ui.get('pickupLabel').textContent, /Đang xác định/);
  ui.reverseRequests[1].reply({ results: [pickupPlace] });
  await flush();
  assert.equal(ui.get('pickupLabel').textContent, 'Gần ' + pickupPlace.label);
  assert.equal(ui.get('pickupLabel').attributes.title, '10.80000, 106.72000');
});

test('editing a search prevents pending reverse lookup from replacing the typed query', async () => {
  const ui = setup({ respectAbort: false });
  ui.point(10.77, 106.7);
  ui.searchText('Dinh Độc Lập', 'pickup');
  ui.reverseRequests[0].reply({ results: [place] });
  await flush();
  assert.equal(ui.get('pickupSearch').value, 'Dinh Độc Lập');
  assert.equal(ui.get('pickupLabel').textContent, 'Chưa chọn điểm đón');
});

test('ride results show both address labels, accept late address enrichment, and retain the booked route', async () => {
  const ui = setup();
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  ui.pending[1].reply({ ...rideResult(), status: 'COMPLETED' });
  await booking;
  const route = ui.get('rideRoute');
  ui.reverseRequests[0].reply({ results: [pickupPlace] });
  ui.reverseRequests[1].reply({ results: [place] });
  await flush();
  assert.equal(route.children[0].children[0].textContent, 'Điểm đón: ');
  assert.equal(route.children[0].children[1].textContent, 'Gần ' + pickupPlace.label);
  assert.equal(route.children[1].children[1].textContent, 'Gần ' + place.label);
  ui.point(10.82, 106.74);
  ui.reverseRequests[2].reply({ results: [{ ...place, label: 'Địa điểm mới' }] });
  await flush();
  assert.equal(route.children[1].children[1].textContent, 'Gần ' + place.label);
});

test('cancelling a pending address after booking leaves a final fallback on the booked route', async () => {
  const ui = setup({ respectAbort: false });
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  ui.pending[1].reply({ ...rideResult(), status: 'COMPLETED' });
  await booking;
  const route = ui.get('rideRoute');
  ui.point(10.82, 106.74);
  assert.equal(route.children[1].children[1].textContent, 'Vị trí đã chọn trên bản đồ');
  ui.reverseRequests[1].reply({ results: [place] });
  await flush();
  assert.equal(route.children[1].children[1].textContent, 'Vị trí đã chọn trên bản đồ');
});

test('expanded address matches are marked as references without moving the chosen point', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.reverseRequests[0].reply({ results: [{ ...pickupPlace, match: 'nearby', searchRadiusMeters: 1000 }] });
  await flush();
  assert.equal(ui.get('pickupLabel').textContent, 'Gần ' + pickupPlace.label);
  assert.match(ui.get('pickupAddressNote').textContent, /có thể cách xa ghim/);
  assert.equal(ui.get('pickupLabel').attributes.title, '10.77690, 106.70090');
  assert.equal(ui.get('book').disabled, false);
});

test('area-only matches show an explicit regional description instead of claiming a street address', async () => {
  const ui = setup();
  ui.point(11.012, 106.495);
  ui.reverseRequests[0].reply({ results: [{ ...pickupPlace, label: 'Ấp Bình Hòa, Thành phố Hồ Chí Minh',
    match: 'area', searchRadiusMeters: 5000 }] });
  await flush();
  assert.match(ui.get('pickupLabel').textContent, /^Khu vực lân cận:/);
  assert.match(ui.get('pickupAddressNote').textContent, /Chưa có tên đường hoặc số nhà sát ghim/);
  assert.equal(ui.get('pickupLabel').attributes.title, '11.01200, 106.49500');
});

test('both inputs search from two characters during continuous typing without resetting the deadline', async () => {
  for (const kind of ['pickup', 'destination']) {
    const ui = setup();
    ui.searchText('C', kind);
    await ui.advance(1000);
    assert.equal(ui.pending.length, 0);
    ui.searchText('Ch', kind);
    await ui.advance(0);
    ui.searchText('Chợ B', kind);
    await ui.advance(0);
    assert.equal(ui.pending.length, 0);
    await ui.advance(1);
    assert.equal(ui.pending.length, 1);
    assert.equal(new URL(ui.pending[0].url, 'http://localhost').searchParams.get('q'), 'Chợ B');
    ui.pending[0].reply({ results: [place] });
    await flush();
    assert.equal(ui.get(kind + 'Results').hidden, false);
    assert.equal(ui.get(kind + 'Search').attributes['aria-expanded'], 'true');
    assert.equal(ui.get('book').disabled, true, 'suggestions do not confirm a point');
  }
});

test('manual search cancels the pending suggestion timer and does not send a duplicate request', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến Thành');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  await ui.advance(1000);
  assert.equal(ui.pending.length, 1);
});

test('typing after a suggestion request cancels it and only the latest suggestions are displayed', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Chợ Bến');
  await ui.advance(1);
  ui.searchText('Dinh Độc Lập');
  assert.equal(ui.pending[0].signal.aborted, true);
  ui.pending[0].reply({ results: [place] });
  await flush();
  assert.equal(ui.get('destinationResults').hidden, true);
  await ui.advance(1);
  ui.pending[1].reply({ results: [{ ...place, name: 'Dinh Độc Lập', label: 'Dinh Độc Lập, Hồ Chí Minh' }] });
  await flush();
  assert.equal(firstResult(ui).children[0].textContent, 'Dinh Độc Lập');
});

test('arrow keys highlight suggestions and Enter confirms the highlighted place', async () => {
  const ui = setup();
  ui.point(10.7769, 106.7009);
  ui.searchText('Chợ Bến Thành');
  await ui.advance(1);
  ui.pending[0].reply({ results: [place, pickupPlace] });
  await flush();
  assert.equal(ui.key('ArrowUp'), true);
  const options = ui.get('destinationResults').children.map(item => item.children[0]);
  assert.equal(options[1].attributes['aria-selected'], 'true');
  assert.equal(ui.key('ArrowDown'), true);
  assert.equal(options[0].attributes['aria-selected'], 'true');
  assert.equal(ui.get('destinationSearch').attributes['aria-activedescendant'], options[0].id);
  assert.equal(ui.key('Enter'), true);
  assert.equal(ui.get('destinationLabel').textContent, place.label);
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.equal(ui.get('destinationSearch').attributes['aria-expanded'], 'false');
  assert.deepEqual(ui.pending[1].body.destination, { lat: place.lat, lng: place.lng });
});

test('Escape closes suggestions, invalidates old options and cancels a pending lookup timer', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến Thành');
  await ui.advance(1);
  ui.pending[0].reply({ results: [place] });
  await flush();
  const oldButton = firstResult(ui);
  assert.equal(ui.key('Escape'), true);
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.equal(ui.get('destinationSearch').attributes['aria-expanded'], 'false');
  oldButton.onclick();
  assert.equal(ui.get('destinationLabel').textContent, 'Chưa chọn điểm đến');
  ui.searchText('Dinh Độc Lập');
  ui.key('Escape');
  await ui.advance(1000);
  assert.equal(ui.pending.length, 1);
});

test('IME composition shows suggestions for partial text while Enter remains reserved for the IME', async () => {
  const ui = setup();
  ui.get('pickupSearch').listeners.compositionstart();
  ui.searchText('Dinh Độc', 'pickup');
  await ui.advance(1);
  assert.equal(ui.pending.length, 1);
  const partial = { ...pickupPlace, name: 'Dinh Độc Lập', label: 'Dinh Độc Lập, Hồ Chí Minh' };
  ui.pending[0].reply({ results: [partial] });
  await flush();
  assert.equal(ui.get('pickupResults').hidden, false);
  assert.equal(ui.key('ArrowDown', 'pickup'), false);
  assert.equal(ui.key('Enter', 'pickup'), false);
  assert.equal(ui.get('pickupLabel').textContent, 'Chưa chọn điểm đón');
  ui.get('pickupSearch').value = 'Dinh Độc Lập';
  ui.get('pickupSearch').listeners.compositionend();
  await ui.advance(1);
  assert.equal(ui.pending.length, 2);
  assert.equal(new URL(ui.pending[1].url, 'http://localhost').searchParams.get('q'), 'Dinh Độc Lập');
});

test('choosing a point on the map cancels scheduled suggestions for that input', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến Thành');
  ui.get('chooseDestination').onclick();
  ui.point(10.8, 106.72);
  await ui.advance(1000);
  assert.equal(ui.pending.length, 0);
  assert.equal(ui.get('destinationLabel').attributes.title, '10.80000, 106.72000');
});

test('cached suggestions appear immediately for both inputs without duplicate network requests', async () => {
  for (const kind of ['pickup', 'destination']) {
    const ui = setup();
    ui.searchText('Chợ Bến Thành', kind);
    const search = ui.search(kind);
    ui.pending[0].reply({ results: [place] });
    await search;
    ui.searchText('Dinh Độc Lập', kind);
    ui.searchText(' CHỢ  BẾN THÀNH ', kind);
    assert.equal(firstResult(ui, kind).children[0].textContent, place.name);
    await ui.advance(1000);
    assert.equal(ui.pending.length, 1);
    assert.equal(ui.get('book').disabled, true);
  }
});

test('typing or deleting text filters known addresses immediately and updates them after 1 ms', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến');
  const search = ui.search();
  ui.pending[0].reply({ results: [place,
    { ...pickupPlace, name: 'Dinh Độc Lập', label: 'Dinh Độc Lập' },
    { ...pickupPlace, name: 'Bến xe Chợ Lớn', label: 'Bến xe Chợ Lớn, Thành phố Hồ Chí Minh' }] });
  await search;
  for (const query of ['cho ben th', 'cho']) {
    ui.searchText(query);
    assert.equal(ui.get('destinationResults').children.length, query === 'cho' ? 2 : 1,
      'partial phrases match together rather than unrelated words spread across an address');
    assert.equal(firstResult(ui).children[0].textContent, place.name);
    assert.equal(ui.pending.length, 1);
  }
  await ui.advance(0);
  assert.equal(ui.pending.length, 1);
  await ui.advance(1);
  assert.equal(ui.pending.length, 2);
  assert.equal(firstResult(ui).children[0].textContent, place.name, 'filtered addresses remain selectable during refresh');
  ui.pending[1].reply({ results: [place, pickupPlace] });
  await flush();
  assert.equal(ui.get('destinationResults').children.length, 2);
  assert.equal(ui.get('destinationSearch').attributes['aria-expanded'], 'true');
  ui.searchText('không liên quan');
  assert.equal(ui.get('destinationResults').hidden, true, 'unrelated prior addresses are not suggested');
});

test('choosing an immediate cached suggestion cancels its refresh and prevents stale replacement', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Chợ Bến');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  ui.searchText('cho ben th');
  await ui.advance(1);
  ui.key('ArrowDown');
  ui.key('Enter');
  assert.equal(ui.pending[1].signal.aborted, true);
  assert.equal(ui.get('destinationLabel').textContent, place.label);
  ui.pending[1].reply({ results: [pickupPlace] });
  await flush();
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.equal(ui.get('destinationLabel').textContent, place.label);
});

test('matching cached addresses remain available if the refresh fails', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  ui.searchText('cho ben thanh');
  await ui.advance(1);
  ui.pending[1].reject(Error('Network unavailable'));
  await flush();
  assert.equal(firstResult(ui).children[0].textContent, place.name);
  assert.match(ui.get('destinationSearchStatus').textContent, /vẫn có thể chọn/);
  assert.equal(ui.get('searchDestination').disabled, false);
});

test('suggestion cache expires and does not reuse a different location bias', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến Thành');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  ui.searchText('');
  await ui.advance(5 * 60 * 1000);
  ui.searchText('Chợ Bến Thành');
  assert.equal(ui.get('destinationResults').hidden, true);
  await ui.advance(1);
  ui.pending[1].reply({ results: [place] });
  await flush();
  ui.point(10.8, 106.72);
  ui.searchText('Chợ Bến Thành');
  assert.equal(ui.get('destinationResults').hidden, true);
  await ui.advance(1);
  assert.equal(ui.pending.length, 3);
  assert.equal(new URL(ui.pending[2].url, 'http://localhost').searchParams.get('lat'), '10.8');
});

test('an in-flight prefix reply provides matching suggestions while typing continues, then searches the latest text', async () => {
  for (const kind of ['pickup', 'destination']) {
    const ui = setup();
    ui.searchText('Ch', kind);
    await ui.advance(1);
    ui.searchText('Chợ B', kind);
    await ui.advance(100);
    ui.searchText('Chợ Bến T', kind);
    await ui.advance(1);
    assert.equal(ui.pending.length, 1, 'new letters are coalesced while one request is active');
    assert.equal(ui.pending[0].signal.aborted, false, 'typing the same name does not repeatedly discard a cold lookup');
    ui.pending[0].reply({ results: [place, pickupPlace] });
    await flush();
    assert.equal(ui.get(kind + 'Search').value, 'Chợ Bến T');
    assert.equal(ui.get(kind + 'Results').children.length, 1, 'only matches for the newer text are displayed');
    assert.equal(firstResult(ui, kind).children[0].textContent, place.name);
    const oldButton = firstResult(ui, kind);
    ui.searchText('Chợ Bến Th', kind);
    oldButton.onclick();
    assert.equal(ui.get(kind + 'Label').textContent, 'Chưa chọn ' + (kind === 'pickup' ? 'điểm đón' : 'điểm đến'));
    await ui.advance(1);
    assert.equal(ui.pending.length, 2);
    assert.equal(new URL(ui.pending[1].url, 'http://localhost').searchParams.get('q'), 'Chợ Bến Th');
    ui.pending[1].reply({ results: [place] });
    await flush();
    assert.equal(firstResult(ui, kind).children[0].textContent, place.name);
    assert.equal(ui.get('book').disabled, true);
  }
});

test('a prefix response with no match for the newer text does not show unrelated options and still refreshes', async () => {
  const ui = setup();
  ui.searchText('Chợ');
  await ui.advance(1);
  ui.searchText('Chợ Bình Tây');
  ui.pending[0].reply({ results: [place] });
  await flush();
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.match(ui.get('destinationSearchStatus').textContent, /Đang cập nhật/);
  await ui.advance(1);
  assert.equal(new URL(ui.pending[1].url, 'http://localhost').searchParams.get('q'), 'Chợ Bình Tây');
});

test('Escape stops an in-flight prefix and prevents a late reply from restarting suggestions', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Ch');
  await ui.advance(1);
  ui.searchText('Chợ Bến T');
  ui.key('Escape');
  assert.equal(ui.pending[0].signal.aborted, true);
  ui.pending[0].reply({ results: [place] });
  await flush();
  await ui.advance(1000);
  assert.equal(ui.pending.length, 1);
  assert.equal(ui.get('destinationResults').hidden, true);
  assert.match(ui.get('destinationSearchStatus').textContent, /Đã đóng/);
});

test('dropdown opens while loading, closes on blur and reopens cached matches on focus', async () => {
  const ui = setup({ respectAbort: false });
  ui.searchText('Chợ Bến');
  assert.equal(ui.get('destinationDropdown').hidden, false);
  assert.equal(ui.get('destinationLoading').hidden, false);
  await ui.advance(1);
  ui.pending[0].reply({ results: [place] });
  await flush();
  assert.equal(ui.get('destinationLoading').hidden, true);
  ui.get('destinationSearch').listeners.blur();
  assert.equal(ui.get('destinationDropdown').hidden, true);
  ui.get('destinationSearch').listeners.focus();
  assert.equal(ui.get('destinationDropdown').hidden, false);
  assert.equal(firstResult(ui).children[0].textContent, place.name);
  assert.equal(ui.pending.length, 1);
});

test('suggestions mark the typed text and bold the completion without interpreting HTML', async () => {
  const ui = setup();
  ui.searchText('cho ben');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  const name = firstResult(ui).children[0];
  assert.equal(name.textContent, 'Chợ Bến Thành');
  assert.equal(name.children[1].textContent, 'Chợ Bến');
  assert.equal(name.children[1].className, 'suggestion-typed');
  assert.equal(name.children[2].textContent, ' Thành');
  let prevented = false;
  firstResult(ui).onmousedown({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'clicking an option keeps input focus until selection');
});

test('network refresh preserves the highlighted location for Enter selection', async () => {
  const ui = setup();
  ui.searchText('Chợ Bến');
  const search = ui.search();
  ui.pending[0].reply({ results: [place] });
  await search;
  ui.searchText('cho ben th');
  ui.key('ArrowDown');
  await ui.advance(1);
  assert.equal(firstResult(ui).attributes['aria-selected'], 'true');
  ui.pending[1].reply({ results: [pickupPlace, place] });
  await flush();
  const options = ui.get('destinationResults').children.map(item => item.children[0]);
  assert.equal(options[1].attributes['aria-selected'], 'true');
  ui.key('Enter');
  assert.equal(ui.get('destinationLabel').textContent, place.label);
  assert.equal(ui.get('destinationDropdown').hidden, true);
});

test('cached suggestions survive a page reload within the same browser session', async () => {
  const storage = new Map();
  const first = setup({ storage });
  first.searchText('Chợ Bến Thành');
  const search = first.search();
  first.pending[0].reply({ results: [place] });
  await search;
  const reloaded = setup({ storage });
  reloaded.searchText('Chợ Bến Thành');
  assert.equal(firstResult(reloaded).children[0].textContent, place.name);
  await reloaded.advance(1000);
  assert.equal(reloaded.pending.length, 0);
  const corrupt = setup({ storage: new Map([['cloudride-place-suggestions-v1', '{invalid json']]) });
  corrupt.searchText('Chợ Bến Thành');
  await corrupt.advance(1);
  assert.equal(corrupt.pending.length, 1, 'invalid browser cache cannot break search');
});

test('cached address matching accepts incomplete ordered words across administrative names', async () => {
  const ui = setup();
  ui.searchText('Tam Phước');
  const search = ui.search();
  const result = { ...place, name: 'Tam Phước', label: 'Tam Phước, Thành phố Biên Hòa, Đồng Nai' };
  ui.pending[0].reply({ results: [result] });
  await search;
  ui.searchText('tam phuoc bien');
  assert.equal(firstResult(ui).attributes['aria-label'], result.label);
  ui.searchText('biên tam');
  assert.equal(ui.get('destinationResults').hidden, true, 'the word order must still match');
});

test('clear button cancels suggestions, clears the selected point and keeps the other endpoint', async () => {
  const ui = setup();
  await readyTrip(ui);
  ui.searchText('Chợ Bến Thành');
  await ui.advance(1);
  const request = ui.pending[1];
  ui.get('destinationClear').onclick();
  assert.equal(request.signal.aborted, true);
  assert.equal(ui.get('destinationSearch').value, '');
  assert.equal(ui.get('destinationClear').hidden, true);
  assert.equal(ui.get('destinationDropdown').hidden, true);
  assert.equal(ui.get('destinationLabel').textContent, 'Chưa chọn điểm đến');
  assert.match(ui.get('pickupLabel').attributes.title, /10.77690/);
  assert.equal(ui.get('book').disabled, true);
});

test('retrying a failed quote keeps both points, rejects duplicate retries and enables booking only after success', async () => {
  const ui = setup();
  ui.selectTrip();
  const original = ui.pending[0].body;
  ui.pending[0].reply({ error: 'Internal upstream error' }, 503);
  await flush();
  const labels = ['pickup', 'destination'].map(kind => ui.get(kind + 'Label').textContent);
  assert.equal(ui.get('retryQuote').hidden, false);
  assert.equal(ui.get('retryQuote').disabled, false);
  const retry = ui.get('retryQuote').onclick();
  await ui.get('retryQuote').onclick();
  assert.equal(ui.pending.length, 2);
  assert.deepEqual(ui.pending[1].body, original);
  assert.equal(ui.markers.length, 2, 'retry does not recreate or move markers');
  assert.equal(ui.get('retryQuote').hidden, true);
  assert.equal(ui.get('book').disabled, true);
  assert.deepEqual(['pickup', 'destination'].map(kind => ui.get(kind + 'Label').textContent), labels);
  ui.pending[1].reply({ fare: 28000, distanceKm: 2.2 });
  await retry;
  assert.equal(ui.get('book').disabled, false);
  assert.equal(ui.get('retryQuote').hidden, true);
  assert.equal(ui.get('fare').textContent, '28.000 ₫');
});

test('changing a point during a quote retry cancels it and ignores its late success', async () => {
  const ui = setup({ respectAbort: false });
  ui.selectTrip();
  ui.pending[0].reply({ error: 'Busy' }, 503);
  await flush();
  const retry = ui.get('retryQuote').onclick();
  ui.point(10.83, 106.75);
  assert.equal(ui.pending[1].signal.aborted, true);
  ui.pending[1].reply({ fare: 999000, distanceKm: 99 });
  await retry;
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('retryQuote').hidden, true);
  ui.pending[2].reply({ fare: 35000, distanceKm: 3 });
  await flush();
  assert.equal(ui.get('fare').textContent, '35.000 ₫');
});

test('network, server, invalid JSON and invalid quote data produce actionable Vietnamese errors', async () => {
  for (const outcome of ['network', 'server', 'json', 'invalid']) {
    const ui = setup();
    ui.selectTrip();
    if (outcome === 'network') ui.pending[0].reject(TypeError('Failed to fetch'));
    if (outcome === 'server') ui.pending[0].invalidJson(503);
    if (outcome === 'json') ui.pending[0].invalidJson();
    if (outcome === 'invalid') ui.pending[0].reply({ fare: 'invalid' });
    await flush();
    assert.match(ui.get('quoteStatus').textContent, /Tính lại giá/);
    assert.doesNotMatch(ui.get('quoteStatus').textContent, /Failed to fetch|Unexpected token|SyntaxError/);
    assert.match(ui.get('quoteStatus').textContent, outcome === 'network' ? /Không kết nối/
      : outcome === 'server' ? /tạm thời gián đoạn/ : /không hợp lệ/);
    assert.equal(ui.get('retryQuote').hidden, false);
    assert.equal(ui.get('book').disabled, true);
  }
});

test('quote requests time out after 20 seconds and recover through explicit retry', async () => {
  const ui = setup();
  ui.selectTrip();
  await ui.advance(19999);
  assert.match(ui.get('quoteStatus').textContent, /Đang tìm tuyến đường/);
  await ui.advance(1);
  assert.equal(ui.pending[0].signal.aborted, true);
  assert.match(ui.get('quoteStatus').textContent, /phản hồi quá lâu/);
  assert.equal(ui.get('book').disabled, true);
  await ui.advance(30000);
  assert.equal(ui.pending.length, 1, 'the app does not retry automatically');
  const retry = ui.get('retryQuote').onclick();
  ui.pending[1].reply({ fare: 28000, distanceKm: 2.2 });
  await retry;
  assert.equal(ui.get('book').disabled, false);
});

test('booking timeouts unlock controls and warn when ride creation has an uncertain result', async () => {
  const ui = setup();
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  const pending = ui.pending.at(-1);
  await ui.advance(20000);
  await booking;
  assert.equal(pending.signal.aborted, true);
  assert.equal(ui.get('method').disabled, false);
  assert.equal(ui.get('book').disabled, false);
  assert.equal(ui.get('book').textContent, 'Thử đặt xe lại');
  assert.match(ui.get('message').textContent, /kết nối hoặc dịch vụ tạm gián đoạn/);
  const count = ui.pending.length;
  await ui.advance(30000);
  assert.equal(ui.pending.length, count, 'booking POST requests are never retried automatically');
  assert.equal(ui.get('fare').textContent, '28.000 ₫');
});

test('no drivers error allows a manual retry with the preserved trip and clears feedback after success', async () => {
  const ui = setup();
  await readyTrip(ui);
  const first = ui.get('book').onclick();
  ui.pending[1].reply({ error: 'Không có tài xế' }, 400);
  await first;
  assert.match(ui.get('message').textContent, /Không có tài xế/);
  assert.equal(ui.get('ride').hidden, true);
  const second = ui.get('book').onclick();
  await ui.get('book').onclick();
  assert.equal(ui.pending.length, 3);
  assert.deepEqual(ui.pending[2].body.pickup, ui.pending[1].body.pickup);
  assert.deepEqual(ui.pending[2].body.destination, ui.pending[1].body.destination);
  ui.pending[2].reply(rideResult());
  await second;
  assert.equal(ui.get('message').hidden, true);
  assert.equal(ui.get('bookingForm').hidden, true);
  assert.equal(ui.get('ride').hidden, false);
});

test('malformed ride responses do not expose technical errors or render a false success', async () => {
  const ui = setup();
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  ui.pending[1].reply({ id: 'r1' });
  await booking;
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(ui.get('book').disabled, false);
  assert.doesNotMatch(ui.get('message').textContent, /undefined|TypeError|Cannot read/);
  assert.match(ui.get('message').textContent, /chưa được xác nhận/);
});

test('location permission, unavailable and timeout errors explain how to enter pickup manually', async () => {
  for (const code of [1, 2, 3]) {
    const ui = setup();
    await readyTrip(ui);
    ui.get('locate').onclick();
    assert.equal(ui.locations[0].options.timeout, 10000);
    ui.locations[0].error({ code });
    assert.match(ui.get('message').textContent, /nhập điểm đón hoặc chọn trên bản đồ/);
    assert.match(ui.get('message').textContent, code === 1 ? /chưa cho phép/ : code === 3 ? /quá nhiều thời gian/ : /Không lấy được/);
    assert.equal(ui.get('book').disabled, false, 'a valid manually selected trip remains usable');
    assert.equal(ui.pending.length, 1);
  }
});

async function completeBooking(ui, result = rideResult()) {
  const booking = ui.get('book').onclick();
  ui.pending.at(-1).reply(result);
  await booking;
}

test('result card shows ride tracker and confirmed backend fare and distance', async () => {
  const ui = setup();
  await readyTrip(ui);
  const result = { ...rideResult(), id: 'ride-12345678-full-identifier', shortCode: 'CR-RIDE99', fare: 43000, distanceKm: 4.75 };
  await completeBooking(ui, result);
  assert.equal(ui.get('rideHeading').textContent, 'Tài xế đang di chuyển đến điểm đón');
  assert.equal(ui.get('rideStatus').textContent, 'Đã có tài xế nhận chuyến');
  assert.equal(ui.get('driverName').textContent, result.driver.name);
  assert.equal(ui.get('driverVehicle').textContent, result.driver.vehicle);
  assert.equal(ui.get('driverPlate').textContent, result.driver.plate);
  assert.equal(ui.get('rideId').textContent, 'CR-RIDE99');
  assert.equal(ui.get('ridePassenger').textContent, 'Khôi');
  assert.equal(ui.get('rideFare').textContent, '43.000 ₫', 'confirmed fare is not copied from the estimate');
  assert.equal(ui.get('rideDistance').textContent, '4,75 km');
  assert.equal(ui.get('fare').textContent, '28.000 ₫');
  const count = ui.pending.length;
  await ui.get('book').onclick();
  assert.equal(ui.pending.length, count, 'a completed selection cannot be booked again accidentally');
});

test('payment presentation distinguishes cash PENDING, AUTHORIZED, CAPTURED, REFUNDED states', async () => {
  for (const [method, status, expected] of [
    ['cash', 'PENDING', 'Chưa thanh toán'],
    ['demo', 'AUTHORIZED', 'Đang giữ tiền tạm (giả lập)'],
    ['demo', 'CAPTURED', 'Đã thanh toán giả lập'],
    ['demo', 'REFUNDED', 'Đã hoàn / hủy giữ tiền']
  ]) {
    const ui = setup();
    await readyTrip(ui, method);
    const result = rideResult(method);
    result.payment.status = status;
    await completeBooking(ui, result);
    assert.equal(ui.get('ridePaymentStatus').textContent, expected);
    assert.equal(ui.get('ridePaymentMethod').textContent, method === 'cash' ? 'Tiền mặt' : 'Ví trực tuyến giả lập');
  }
});

test('new ride clears route and driver, preserves payment method, and sends no automatic requests', async () => {
  const ui = setup();
  await readyTrip(ui, 'demo');
  await completeBooking(ui, rideResult('demo'));
  const driver = ui.markers.at(-1);
  const count = ui.pending.length;
  ui.get('newRide').onclick();
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(ui.get('method').value, 'demo');
  for (const kind of ['pickup', 'destination']) {
    assert.equal(ui.get(kind + 'Search').value, '');
    assert.equal(ui.get(kind + 'Clear').hidden, true);
    assert.equal(ui.get(kind + 'Dropdown').hidden, true);
    assert.match(ui.get(kind + 'Label').textContent, /Chưa chọn/);
  }
  assert.ok(ui.mapCalls.removed.includes(driver));
  assert.equal(ui.get('fare').textContent, '— ₫');
  assert.equal(ui.get('book').disabled, true);
  ui.get('newRide').onclick();
  await ui.advance(1000);
  assert.equal(ui.pending.length, count);
  ui.selectTrip();
  ui.pending.at(-1).reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.equal(ui.get('book').disabled, false);
  assert.equal(ui.get('book').textContent, 'Xác nhận đặt xe');
});

test('Chạm bản đồ khi đang đi không được làm mất chuyến và nút theo dõi', async () => {
  for (const status of ['SEARCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS']) {
    const ui = setup();
    await readyTrip(ui);
    await completeBooking(ui, { ...savedRide(), status });
    ui.point(10.84, 106.76);
    assert.equal(ui.get('ride').hidden, false, status);
    assert.equal(ui.pending.length, 2);
    assert.ok(ui.intervals.size > 0);
  }
});

test('editing a completed selection hides its result and driver before calculating the new trip', async () => {
  const ui = setup();
  await readyTrip(ui);
  await completeBooking(ui, { ...savedRide(), status: 'COMPLETED' });
  const driver = ui.markers.at(-1);
  ui.point(10.84, 106.76);
  assert.equal(ui.get('ride').hidden, true);
  assert.ok(ui.mapCalls.removed.includes(driver));
  assert.equal(ui.get('book').disabled, true);
  ui.pending.at(-1).reply({ fare: 35000, distanceKm: 3 });
  await flush();
  assert.equal(ui.get('book').disabled, false);
});

test('driver text is inserted safely and SEARCHING state hides driver until accepted', async () => {
  const ui = setup();
  await readyTrip(ui);
  const result = rideResult();
  result.driver.name = '<img src=x onerror=alert(1)>';
  result.driver.plate = '<b>59-A1</b>';
  await completeBooking(ui, result);
  assert.equal(ui.get('driverName').textContent, result.driver.name);
  assert.equal(ui.get('driverName').children.length, 0);
  assert.equal(ui.get('driverPlate').textContent, result.driver.plate);
  assert.equal(typeof ui.markers.at(-1).popup, 'object', 'Leaflet receives a DOM text container, not an HTML string');
  assert.match(ui.markers.at(-1).popup.textContent, /<img src=x/);
  assert.equal(ui.get('rideStatus').textContent, 'Đã có tài xế nhận chuyến');
});

test('incomplete or inconsistent ride details cannot display a misleading result card', async () => {
  for (const mutate of [ride => { ride.distanceKm = -1; }, ride => { ride.driver.lat = 999; },
    ride => { delete ride.driver.plate; }, ride => { ride.payment.method = 'demo'; }]) {
    const ui = setup();
    await readyTrip(ui);
    const result = rideResult();
    mutate(result);
    await completeBooking(ui, result);
    assert.equal(ui.get('ride').hidden, true);
    assert.match(ui.get('message').textContent, /chưa được xác nhận/);
  }
});

function savedRide(method = 'cash') {
  return { ...rideResult(method), pickup: { lat: 10.7769, lng: 106.7009 }, destination: { lat: 10.79, lng: 106.71 } };
}

test('no public health badge clutter on customer screen and restores booking metadata', async () => {
  const ui = setup();
  assert.equal(ui.healthRequests.length, 0);
});

test('successful booking saves its ID and confirmed trip for a full reload', async () => {
  const persistent = new Map();
  const ui = setup({ persistent });
  await readyTrip(ui, 'demo');
  ui.reverseRequests[0].reply({ results: [pickupPlace] });
  ui.reverseRequests[1].reply({ results: [place] });
  await flush();
  const ride = savedRide('demo');
  await completeBooking(ui, ride);
  assert.equal(persistent.get('cloudride_last_ride_id'), ride.id);
  const reload = setup({ persistent });
  assert.equal(reload.pending[0].url, '/api/rides/' + encodeURIComponent(ride.id));
  reload.pending[0].reply(ride);
  await flush();
  assert.equal(reload.get('ride').hidden, false);
  assert.equal(reload.get('ridePassenger').textContent, 'Khôi');
  assert.equal(reload.get('pickupSearch').value, 'Gần ' + pickupPlace.label);
  assert.equal(reload.get('ridePaymentStatus').textContent, 'Đang giữ tiền tạm (giả lập)');
  assert.equal(reload.get('book').disabled, true);
  assert.equal(reload.pending.length, 1, 'restoring a ride never posts another booking or quote');
});

test('legacy main ride ID restores without trip metadata and resolves its addresses', async () => {
  const ride = savedRide();
  const ui = setup({ persistent: new Map([['cloudride_last_ride_id', ride.id]]) });
  ui.pending[0].reply(ride);
  await flush();
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.reverseRequests.length, 2);
  ui.reverseRequests[0].reply({ results: [pickupPlace] });
  await flush();
  assert.match(ui.get('rideRoute').textContent, /Điểm đón mẫu/);
  assert.match(ui.get('rideUpdated').textContent, /khôi phục/);
});

test('starting a new ride after restoration clears saved identity and prevents another reload restore', async () => {
  const ride = savedRide();
  const persistent = new Map([['cloudride_last_ride_id', ride.id]]);
  const ui = setup({ persistent });
  ui.pending[0].reply(ride);
  await flush();
  ui.get('newRide').onclick();
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(persistent.has('cloudride_last_ride_id'), false);
  const reload = setup({ persistent });
  assert.equal(reload.pending.length, 0);
});

test('late address enrichment is saved with the matching completed ride for the next reload', async () => {
  const persistent = new Map();
  const ui = setup({ persistent });
  await readyTrip(ui);
  await completeBooking(ui, savedRide());
  ui.reverseRequests[0].reply({ results: [pickupPlace] });
  ui.reverseRequests[1].reply({ results: [place] });
  await flush();
  const stored = JSON.parse(persistent.get('cloudride_last_trip_v1'));
  assert.equal(stored.labels.pickup, 'Gần ' + pickupPlace.label);
  assert.equal(stored.labels.destination, 'Gần ' + place.label);
});

test('late restore cannot replace a new selection even when abort is ignored', async () => {
  const ride = savedRide();
  const persistent = new Map([['cloudride_last_ride_id', ride.id]]);
  const ui = setup({ persistent, respectAbort: false });
  ui.point(11, 107);
  ui.pending[0].reply(ride);
  await flush();
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(ui.get('pickupLabel').attributes.title, '11.00000, 107.00000');
  assert.equal(persistent.has('cloudride_last_ride_id'), false);
});

test('restore keeps the saved ID after network failure but removes a missing or malformed ride', async () => {
  const ride = savedRide();
  for (const outcome of ['network', 'missing', 'malformed']) {
    const persistent = new Map([['cloudride_last_ride_id', ride.id]]);
    const ui = setup({ persistent });
    if (outcome === 'network') ui.pending[0].reject(Error('offline'));
    if (outcome === 'missing') ui.pending[0].reply({ error: 'Không tìm thấy' }, 404);
    if (outcome === 'malformed') ui.pending[0].reply({ ...ride, pickup: { lat: 999, lng: 0 } });
    await flush();
    assert.equal(persistent.has('cloudride_last_ride_id'), outcome === 'network');
    assert.equal(ui.get('ride').hidden, true);
  }
});

test('clearing trip switches back from ride tracker to booking form', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = savedRide();
  await completeBooking(ui, ride);
  assert.equal(ui.get('bookingForm').hidden, true);
  assert.equal(ui.get('ride').hidden, false);
  ui.get('clearPoints').onclick();
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(ui.get('bookingForm').hidden, false);
});

test('Đăng xuất trong lúc đặt xe không hiển thị kết quả cũ cho khách tiếp theo', async () => {
  const ui = setup();
  await readyTrip(ui);
  const booking = ui.get('book').onclick();
  const pending = ui.pending.at(-1);
  ui.logout();
  ui.login({ id: 'new-user', name: 'Khách khác', role: 'customer' }, 'new-token');
  pending.reply(savedRide());
  await booking;
  assert.equal(ui.get('ride').hidden, true);
  assert.equal(ui.get('bookingForm').hidden, false);
});

test('Đăng nhập lại khi mất mã chuyến trên máy vẫn tìm được chuyến đang đi', async () => {
  const ui = setup({ authenticated: false });
  ui.mockWindow.location = { pathname: '/' };
  ui.login();
  const lookup = ui.pending.at(-1);
  assert.equal(lookup?.url, '/api/rides?userId=user1');
  lookup.reply([{ ...savedRide(), id: 'old', status: 'COMPLETED' }, { ...savedRide(), status: 'IN_PROGRESS' }]);
  await flush();
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.get('rideStatus').textContent, 'Đang trong chuyến đi');
});

test('Đổi tài khoản không mang địa chỉ và giá chuyến cũ sang khách khác', async () => {
  const ui = setup();
  await readyTrip(ui);
  await completeBooking(ui, savedRide());
  ui.logout();
  ui.login({ id: 'another', role: 'customer', name: 'Khách khác' });
  assert.equal(ui.get('pickupLabel').attributes.title, '');
  assert.equal(ui.get('destinationLabel').attributes.title, '');
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('fare').textContent, '— ₫');
});

test('Nếu mất phản hồi tạo chuyến, lần đặt lại bị trùng phải mở chuyến đang có', async () => {
  const ui = setup();
  await readyTrip(ui);
  const first = ui.get('book').onclick();
  ui.pending.at(-1).reject(Error('offline'));
  await first;
  const retry = ui.get('book').onclick();
  ui.pending.at(-1).reply({ error: 'Bạn đang có chuyến chưa hoàn thành' }, 409);
  await flush();
  assert.equal(ui.pending.at(-1).url, '/api/rides?userId=user1');
  ui.pending.at(-1).reply([savedRide()]);
  await retry;
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.pending.filter(r => r.url === '/api/rides').length, 2);
});

test('Hồ sơ tài xế tạm thiếu khi tải lại vẫn theo dõi và hủy được chuyến', async () => {
  const ride = { ...savedRide(), driverId: 'd1', driver: null };
  const ui = setup({ persistent: new Map([['cloudride_last_ride_id', ride.id]]) });
  ui.pending[0].reply(ride);
  await flush();
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.get('cancelActiveRide').hidden, false);
  assert.equal(ui.get('rideDriverBox').hidden, true);
  const poll = [...ui.intervals.values()][0]();
  ui.pending.at(-1).reply(savedRide());
  await poll;
  assert.equal(ui.get('rideDriverBox').hidden, false);
});

test('Khi giá thay đổi khách phải tính lại và xác nhận trước khi gửi chuyến', async () => {
  const ui = setup();
  await readyTrip(ui);
  const book = ui.get('book').onclick();
  ui.pending.at(-1).reply({ code: 'FARE_CHANGED', error: 'Giá đã đổi' }, 409);
  await book;
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('retryQuote').textContent, 'Tính lại giá');
  assert.equal(ui.get('retryQuote').hidden, false);
  const quote = ui.get('retryQuote').onclick();
  ui.pending.at(-1).reply({ fare: 32000, distanceKm: 3 });
  await quote;
  assert.equal(ui.get('fare').textContent, '32.000 ₫');
  assert.equal(ui.get('book').disabled, false);
  assert.equal(ui.pending.filter(r => r.url === '/api/rides').length, 1);
});

test('Báo số tài xế gần khách, khóa nút đặt nếu tài xế cuối vừa rời trang', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2, serviceable: true, nearbyDriverCount: 1 });
  await flush();
  assert.match(ui.get('quoteStatus').textContent, /Có 1 tài xế gần khu vực bạn/);
  const submit = ui.get('book').onclick();
  ui.pending.at(-1).reply({ code: 'NO_NEARBY_DRIVER', error: 'Hiện tại không có tài xế gần khu vực bạn đặt.' }, 503);
  await submit;
  assert.equal(ui.get('book').disabled, true);
  assert.equal(ui.get('retryQuote').textContent, 'Tìm lại tài xế');
  assert.equal(ui.get('retryQuote').hidden, false);
  assert.match(ui.get('quoteStatus').textContent, /không có tài xế/);
});

test('Số tài xế lúc tìm xe thay đổi theo phản hồi mới nhất của máy chủ', async () => {
  const ui = setup();
  await readyTrip(ui);
  const waiting = { ...savedRide(), status: 'SEARCHING', driver: null, driverId: null };
  await completeBooking(ui, { ...waiting, nearbyDriverCount: 2 });
  assert.match(ui.get('offeredDriverHint').textContent, /Có 2 tài xế/);
  const poll = [...ui.intervals.values()].at(-1)();
  ui.pending.at(-1).reply({ ...waiting, nearbyDriverCount: 0 });
  await poll;
  assert.match(ui.get('offeredDriverHint').textContent, /không có tài xế/);
  assert.doesNotMatch(ui.get('searchingHeadline').textContent, /gửi yêu cầu/);
});

test('Ban đầu hết xe, có thể tìm lại tài xế mà không chọn lại điểm', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2, serviceable: false });
  await flush();
  assert.equal(ui.get('retryQuote').textContent, 'Tìm lại tài xế');
  assert.equal(ui.get('retryQuote').hidden, false);
  const quote = ui.get('retryQuote').onclick();
  ui.pending.at(-1).reply({ fare: 28000, distanceKm: 2.2, serviceable: true });
  await quote;
  assert.equal(ui.get('book').disabled, false);
});

test('Khi tài xế nhận chuyến, bản đồ bao cả xe và giữ mức thu phóng ở lần cập nhật sau', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = {
    ...savedRide(), routeGeometry: [[10.7769, 106.7009], [10.79, 106.71]],
    simulatedDriverPos: { lat: 10.82, lng: 106.65, remainingKm: 8, remainingMin: 18 }
  };
  await completeBooking(ui, { ...ride, status: 'SEARCHING', driver: null, simulatedDriverPos: null });
  const poll = async next => {
    const pending = [...ui.intervals.values()].at(-1)();
    ui.pending.at(-1).reply(next);
    await pending;
  };
  await poll(ride);
  assert.ok(ui.mapCalls.bounds.at(-1).some(([lat, lng]) => lat === 10.82 && lng === 106.65));
  const count = ui.mapCalls.bounds.length;
  await poll({ ...ride, simulatedDriverPos: { ...ride.simulatedDriverPos, lat: 10.81 } });
  assert.equal(ui.mapCalls.bounds.length, count);
  await poll({ ...ride, status: 'ARRIVED', simulatedDriverPos: ride.pickup });
  assert.deepEqual(ui.mapCalls.bounds.at(-1), ride.routeGeometry);
});

test('Khi hủy chậm, thăm dò không được bật lại nút Hủy và gửi thêm lệnh', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = savedRide();
  await completeBooking(ui, ride);
  const button = ui.get('cancelActiveRide');
  const polling = [...ui.intervals.values()][0]();
  const read = ui.pending.at(-1);
  const cancelling = button.onclick();
  const write = ui.pending.at(-1);
  read.reply({ ...ride, status: 'ARRIVED' });
  await polling;
  assert.equal(button.disabled, true);
  button.onclick();
  assert.equal(ui.pending.filter(r => r.url.endsWith('/status')).length, 1);
  write.reply({ ...ride, status: 'CANCELLED', payment: { method: 'cash', status: 'CANCELLED' } });
  await cancelling;
  assert.equal(ui.get('rideStatus').textContent, 'Chuyến đi đã hủy');
});

test('Mất kết nối khi theo dõi chuyến phải có cảnh báo và tự hết khi nhận lại dữ liệu', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = savedRide();
  await completeBooking(ui, ride);
  const poll = [...ui.intervals.values()][0];
  const failing = poll();
  ui.pending.at(-1).reply({ error: 'Ride tạm dừng' }, 503);
  await failing;
  assert.match(ui.get('rideUpdated').textContent, /chưa cập nhật/i);
  assert.equal(ui.get('rideStatus').textContent, 'Đã có tài xế nhận chuyến');
  const recovered = poll();
  ui.pending.at(-1).reply({ ...ride, status: 'ARRIVED' });
  await recovered;
  assert.match(ui.get('rideUpdated').textContent, /đồng bộ lúc/i);
  assert.equal(ui.get('rideStatus').textContent, 'Tài xế đã đến điểm đón');
});

test('Kết quả thăm dò chậm không được mở lại chuyến khách vừa hủy', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = savedRide();
  await completeBooking(ui, ride);
  const polling = [...ui.intervals.values()][0]();
  const oldRead = ui.pending.at(-1);
  const cancel = ui.get('cancelActiveRide').onclick();
  ui.pending.at(-1).reply({ ...ride, status: 'CANCELLED', payment: { method: 'cash', status: 'CANCELLED' } });
  await cancel;
  oldRead.reply(ride);
  await polling;
  assert.equal(ui.get('rideStatus').textContent, 'Chuyến đi đã hủy');
  assert.equal(ui.intervals.size, 0);
});

test('Chuyến kết thúc vẫn cập nhật đến khi thanh toán được đồng bộ', async () => {
  const ui = setup();
  await readyTrip(ui, 'demo');
  const ride = { ...savedRide('demo'), status: 'COMPLETED', paymentSyncPending: true };
  await completeBooking(ui, ride);
  assert.match(ui.get('ridePaymentStatus').textContent, /chờ đồng bộ/i);
  assert.equal(ui.intervals.size, 1);
  const polling = [...ui.intervals.values()][0]();
  ui.pending.at(-1).reply({ ...ride, paymentSyncPending: false, payment: { method: 'demo', status: 'CAPTURED' } });
  await polling;
  assert.equal(ui.get('ridePaymentStatus').textContent, 'Đã thanh toán giả lập');
  assert.equal(ui.intervals.size, 0);
});

async function loginPortal(ui, user) {
  const login = ui.get('authForm').onsubmit({ preventDefault() {} });
  assert.equal(ui.pending.at(-1).url, '/api/auth/login');
  ui.pending.at(-1).reply({ user, token: 'token-' + user.id });
  await login;
  if (user.role === 'driver') {
    assert.equal(ui.pending.at(-1).url, '/api/drivers/' + user.driverId + '/presence');
    ui.pending.at(-1).reply({ active: true });
    await flush();
  }
}

test('Tab tài xế gửi tín hiệu định kỳ, ngắt khi rời trang và tạo mã mới khi quay lại', async () => {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'tx', role: 'driver', driverId: 'd1', name: 'Minh' });
  const signals = () => ui.pending.filter(req => req.url.endsWith('/presence'));
  const first = signals()[0];
  assert.equal(first.body.active, true);
  assert.ok(first.body.tabId);
  const beat = [...ui.intervals.values()].at(-1);
  beat();
  assert.deepEqual(signals()[1].body, first.body);
  ui.mockWindow.dispatchEvent({ type: 'pagehide' });
  assert.equal(signals()[2].keepalive, true);
  assert.deepEqual(signals()[2].body, { ...first.body, active: false });
  assert.ok(![...ui.intervals.values()].includes(beat));
  ui.mockWindow.dispatchEvent({ type: 'pageshow' });
  const reopened = signals()[3];
  assert.equal(reopened.body.active, true);
  assert.notEqual(reopened.body.tabId, first.body.tabId);
  ui.get('logoutBtn').onclick();
  assert.deepEqual(signals()[4].body, { ...reopened.body, active: false });
  assert.equal(signals()[4].headers.authorization, 'Bearer token-tx');
  ui.mockWindow.dispatchEvent({ type: 'pageshow' });
  assert.equal(signals().length, 5);
});

test('Thẻ mời nhận chuyến hiện tên hai địa chỉ, không hiện cặp tọa độ', async () => {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'tx', role: 'driver', driverId: 'd1', name: 'Minh' });
  ui.pending.at(-2).reply({ ...savedRide().driver, approvalStatus: 'approved', isOnline: true });
  ui.pending.at(-1).reply([{
    ...savedRide(), status: 'SEARCHING', driver: null, driverId: null,
    pickupAddress: 'Dinh Độc Lập', destinationAddress: 'Chợ Bến Thành'
  }]);
  await flush();
  const text = ui.get('driverOffersBox').textContent;
  assert.match(text, /Đón: Dinh Độc Lập/);
  assert.match(text, /Đến: Chợ Bến Thành/);
  assert.doesNotMatch(text, /10\.7769|106\.7009/);
});

test('Ba tab Khách, Tài xế, Admin giữ đúng vai trò sau F5 và đăng xuất độc lập', async () => {
  const persistent = new Map();
  const tabs = [
    { id: 'khach', role: 'customer' },
    { id: 'taixe', role: 'driver', driverId: 'd1' },
    { id: 'admin', role: 'admin' }
  ].map(user => ({ user, storage: new Map() }));
  const openTab = tab => {
    const ui = setup({ authenticated: false, persistent, storage: tab.storage, mapAvailable: false });
    ui.startPortal();
    return ui;
  };
  for (const tab of tabs) {
    const ui = openTab(tab);
    await loginPortal(ui, tab.user);
  }
  for (const tab of tabs) {
    const ui = openTab(tab);
    assert.equal(ui.pending[0]?.url, '/api/auth/me');
    assert.equal(ui.pending[0].headers.authorization, 'Bearer token-' + tab.user.id);
    ui.pending[0].reply({ user: tab.user });
    await flush();
    assert.equal(ui.mockWindow.__cloudrideAuthUser.role, tab.user.role);
    ui.get('logoutBtn').onclick();
    assert.equal(openTab(tab).pending.length, 0);
  }
  assert.equal(persistent.has('cloudride_auth_token_v1'), false);
});

test('F5 khi User lỗi 503 giữ phiên để thử lại, nhưng không mở giao diện trước khi xác minh', async () => {
  const options = { authenticated: false, persistent: new Map(), storage: new Map() };
  const first = setup(options);
  first.startPortal();
  await loginPortal(first, { id: 'khach', role: 'customer' });
  const offline = setup(options);
  offline.startPortal();
  offline.pending[0].reply({ error: 'User tạm dừng' }, 503);
  await flush();
  assert.equal(offline.get('appWorkspace').hidden, true);
  const reload = setup(options);
  reload.startPortal();
  assert.equal(reload.pending[0]?.headers.authorization, 'Bearer token-khach');
  assert.match(offline.get('authFeedback').textContent, /tải lại/i);
  reload.pending[0].reply({ user: { id: 'khach', role: 'customer' } });
  await flush();
  assert.equal(reload.get('appWorkspace').hidden, false);
});

test('Hết phiên lúc theo dõi chuyến phải yêu cầu đăng nhập lại, không để trạng thái cũ đứng im', async () => {
  const ui = setup({ authenticated: false });
  ui.startPortal();
  const user = { id: 'user1', name: 'Khôi', role: 'customer' };
  await loginPortal(ui, user);
  ui.pending.at(-1).reply([savedRide()]);
  await flush();
  assert.equal(ui.get('ride').hidden, false);
  const polling = [...ui.intervals.values()].at(-1)();
  assert.match(ui.pending.at(-1).url, /rides\/ride-/);
  ui.pending.at(-1).reply({ error: 'Hết phiên' }, 401);
  await polling;
  assert.equal(ui.get('appWorkspace').hidden, true);
  assert.match(ui.get('authFeedback').textContent, /hết hạn/);
  assert.equal(ui.mockWindow.__cloudrideAuthToken, '');
  await loginPortal(ui, user);
  ui.pending.at(-1).reply([savedRide()]);
  await flush();
  assert.equal(ui.get('ride').hidden, false);
});

async function adminDrivers(drivers) {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'admin', role: 'admin', name: 'Admin' });
  const panel = ui.get('tabAdmin');
  const reply = async (list, rides = []) => {
    ui.healthRequests.at(-1).reply({ services: {} });
    ui.pending.at(-2).reply(list);
    ui.pending.at(-1).reply(rides);
    await flush();
  };
  await reply(drivers);
  const refresh = async (list, rides) => {
    const tick = [...ui.intervals.values()][0];
    tick();
    tick();
    await reply(list, rides);
  };
  const links = node => node.href ? [node] : (node.children || []).flatMap(links);
  return { ui, panel, refresh, mapLinks: () => links(panel).filter(link => link.href.includes('google.com/maps/')) };
}

test('Quản trị chỉ hiện địa chỉ từng xe, dùng lại kết quả sau khi làm mới', async () => {
  const drivers = require('../services/demo-data').createDemoDrivers();
  const { ui, panel, refresh, mapLinks } = await adminDrivers(drivers);
  assert.equal(mapLinks().length, 0);
  assert.match(panel.textContent, /Vị trí hiện tại/);
  assert.equal(ui.reverseRequests.length, 1);
  await refresh(drivers);
  for (const [i, driver] of drivers.entries()) {
    assert.equal(ui.reverseRequests.length, i + 1);
    assert.equal(ui.reverseRequests[i].url, '/api/places/reverse?lat=' + driver.lat + '&lng=' + driver.lng);
    const address = 'Đường số ' + (i + 1);
    ui.reverseRequests[i].reply({ results: [{ label: 'Địa danh, ' + address, address, match: 'nearby' }] });
    await flush();
  }
  await refresh(drivers);
  assert.equal(ui.reverseRequests.length, 10);
  assert.match(panel.textContent, /Đường số 10/);
  assert.doesNotMatch(panel.textContent, /Đang tra địa chỉ|Gần Đường|Địa danh|PTIT|Xem bản đồ|theo đường thẳng/);
});

test('Vị trí trên hành trình chỉ thay ghim của đúng tài xế đang chạy chuyến', async () => {
  const drivers = require('../services/demo-data').createDemoDrivers().slice(0, 1);
  const { ui, panel, refresh } = await adminDrivers(drivers);
  ui.reverseRequests[0].reply({ results: [{ label: 'Man Thiện' }] });
  await flush();
  const ride = { ...savedRide(), driverId: 'd1', status: 'IN_PROGRESS', simulatedDriverPos: { lat: 10.85, lng: 106.78 } };
  await refresh(drivers, [ride]);
  assert.equal(ui.reverseRequests[1].url, '/api/places/reverse?lat=10.85&lng=106.78');
  ui.reverseRequests[1].reply({ results: [{ label: 'Lê Văn Việt' }] });
  await flush();
  assert.match(panel.textContent, /Vị trí mô phỏng/);
  assert.match(panel.textContent, /Lê Văn Việt/);
  await refresh(drivers, [{ ...ride, status: 'COMPLETED' }]);
  assert.match(panel.textContent, /Man Thiện/);
  assert.doesNotMatch(panel.textContent, /Lê Văn Việt/);
});

test('Quản trị cập nhật đúng xe khi đổi ghim, thiếu tọa độ hoặc dịch vụ địa chỉ tạm ngừng', async () => {
  const first = { id: 'd1', name: 'Sơn2', lat: 10.84825, lng: 106.78695, isOnline: true };
  const { ui, panel, refresh, mapLinks } = await adminDrivers([first]);
  const moved = { ...first, lat: 10.777, lng: 106.6955, isOnline: false };
  const noPoint = { id: 'd2', name: 'Bình2', lat: null, lng: 106.7 };
  await refresh([moved, noPoint]);
  ui.reverseRequests[0].reply({ results: [{ label: 'Địa chỉ cũ' }] });
  await flush();
  ui.reverseRequests[1].reply({ error: 'Chưa tra được địa chỉ' }, 503);
  await flush();
  assert.match(panel.textContent, /10\.77700, 106\.69550/);
  assert.match(panel.textContent, /Chưa có vị trí/);
  assert.doesNotMatch(panel.textContent, /Địa chỉ cũ|PTIT/);
  assert.match(panel.textContent, /Vị trí đã lưu/);
  assert.equal(mapLinks().length, 0);
  await ui.advance(60001);
  await refresh([moved, noPoint]);
  ui.reverseRequests[2].reply({ results: [{ label: 'Bến Thành', match: 'area' }] });
  await flush();
  assert.match(panel.textContent, /Bến Thành/);
  assert.doesNotMatch(panel.textContent, /Khu vực lân cận/);
});

test('Admin có thể đồng bộ giao dịch nằm ngoài 15 chuyến mới và thấy nó rời danh sách chờ', async () => {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'admin', role: 'admin', name: 'Admin' });
  const recent = Array.from({ length: 16 }, (_, i) => ({
    ...savedRide(), id: 'recent-' + i, shortCode: 'CR-NEW-' + i, status: 'COMPLETED', createdAt: new Date().toISOString(),
    payment: { method: 'cash', status: 'CAPTURED' }
  }));
  const old = { ...savedRide('demo'), id: 'old-ride', shortCode: 'CR-OLD', status: 'CANCELLED',
    driver: null, paymentSyncPending: true, createdAt: '2026-01-01T07:00:00Z' };
  const loadAdmin = async rides => {
    ui.healthRequests.at(-1).reply({ services: {} });
    ui.pending.at(-2).reply([]);
    ui.pending.at(-1).reply(rides);
    await flush();
  };
  await loadAdmin([...recent, old]);
  const panel = ui.get('tabAdmin');
  assert.match(panel.textContent, /CR-OLD/);
  assert.ok(panel.textContent.indexOf('CR-OLD') < panel.textContent.indexOf('CR-NEW-0'));
  assert.match(panel.textContent, /Chờ đồng bộ thanh toán/);
  const findSync = node => node.textContent === 'Đồng bộ thanh toán treo' ? node : node.children?.map(findSync).find(Boolean);
  const retry = findSync(panel).onclick();
  assert.equal(ui.pending.at(-1).url, '/api/rides/old-ride/retry-payment');
  const synced = { ...old, paymentSyncPending: false, payment: { method: 'demo', status: 'REFUNDED' } };
  ui.pending.at(-1).reply(synced);
  await flush();
  await loadAdmin([...recent, synced]);
  await retry;
  assert.doesNotMatch(panel.textContent, /Đồng bộ thanh toán treo|old-ride/);
  assert.match(panel.textContent, /Đã đồng bộ thanh toán chuyến #CR-OLD/);
  assert.match(panel.textContent, /CR-NEW-0/);
});

test('Admin vẫn thấy trạng thái dịch vụ và nhật ký khi Driver ngừng', async () => {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'admin', role: 'admin', name: 'Admin' });
  ui.healthRequests[0].reply({ services: { user: 'ok', driver: 'down', ride: 'ok', payment: 'ok' } }, 503);
  ui.pending.find(r => r.url === '/api/drivers?includeAll=1').reply({ error: 'Driver lỗi' }, 503);
  ui.pending.find(r => r.url === '/api/admin/rides').reply([]);
  await flush();
  const admin = ui.get('tabAdmin').textContent;
  assert.match(admin, /Driver Service.*down/);
  assert.match(admin, /Nhật ký/);
  assert.match(admin, /tài xế/i);
});

test('Phản hồi lịch sử trễ của khách cũ không được ghi đè hoặc đăng xuất tài khoản mới', async () => {
  for (const status of [200, 401]) {
    const ui = setup({ authenticated: false, mapAvailable: false });
    ui.startPortal();
    await loginPortal(ui, { id: 'a', role: 'customer', name: 'Khách A' });
    ui.pending.at(-1).reply([]);
    await flush();
    ui.get('historyTabBtn').onclick();
    const previous = ui.pending.at(-1);
    ui.get('logoutBtn').onclick();
    await loginPortal(ui, { id: 'b', role: 'customer', name: 'Khách B' });
    ui.pending.at(-1).reply([]);
    await flush();
    ui.get('historyTabBtn').onclick();
    ui.pending.at(-1).reply([]);
    await flush();
    previous.reply(status === 200 ? [savedRide()] : {}, status);
    await flush();
    assert.equal(ui.mockWindow.__cloudrideAuthUser?.id, 'b');
    assert.match(ui.get('tabHistory').textContent, /Khách B/);
    assert.doesNotMatch(ui.get('tabHistory').textContent, /Khách A/);
  }
});

test('Lời mời chưa nhận chỉ xuất hiện ở tab Tài xế, không tính vào lịch sử', async () => {
  const ui = setup({ authenticated: false, mapAvailable: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'tx', role: 'driver', driverId: 'd1', name: 'Minh' });
  ui.get('historyTabBtn').onclick();
  ui.pending.at(-1).reply([{ ...savedRide(), status: 'SEARCHING', driver: null, driverId: null }]);
  await flush();
  assert.match(ui.get('tabHistory').textContent, /Chưa có chuyến/);
});

test('Tài xế được duyệt khi đang mở tab có thể chọn vị trí ngay, bị khóa thì dừng', async () => {
  const ui = setup({ authenticated: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'tx', role: 'driver', driverId: 'd1', name: 'Minh' });
  const replyDriver = async approvalStatus => {
    ui.pending.at(-2).reply({ ...savedRide().driver, approvalStatus, isOnline: false });
    ui.pending.at(-1).reply([]);
    await flush();
  };
  await replyDriver('pending');
  const refresh = [...ui.intervals.values()][0];
  refresh();
  await replyDriver('approved');
  ui.point(10.79, 106.71);
  assert.equal(ui.pending.at(-1).url, '/api/drivers/d1/location');
  ui.pending.at(-1).reply({});
  await flush();
  await replyDriver('locked');
  const count = ui.pending.length;
  ui.point(10.79, 106.71);
  assert.equal(ui.pending.length, count);
});

test('Bản đồ, vị trí mẫu và GPS ngừng đổi vị trí khi tài xế đang chạy, mở lại sau chuyến', async () => {
  const ui = setup({ authenticated: false });
  ui.startPortal();
  await loginPortal(ui, { id: 'tx', role: 'driver', driverId: 'd1', name: 'Minh' });
  const reply = async rides => {
    ui.pending.at(-2).reply({ ...savedRide().driver, approvalStatus: 'approved', isOnline: true });
    ui.pending.at(-1).reply(rides);
    await flush();
  };
  await reply([]);
  const refresh = [...ui.intervals.values()][0];
  ui.get('driverLocateBtn').onclick();
  const gps = ui.locations.at(-1);
  const assigned = { ...savedRide(), driverId: 'd1' };
  refresh();
  await reply([assigned]);
  const count = ui.pending.length;
  ui.point(21.0285, 105.8542);
  gps.success({ coords: { latitude: 21.0285, longitude: 105.8542 } });
  await flush();
  assert.equal(ui.pending.length, count);
  assert.equal(ui.get('driverLocateBtn').disabled, true);
  assert.equal(ui.get('driverPresetRow').children.every(btn => btn.disabled), true);
  assert.equal(ui.get('driverAvailabilityBtn').disabled, true);
  refresh();
  await reply([{ ...assigned, status: 'COMPLETED' }]);
  assert.equal(ui.get('driverLocateBtn').disabled, false);
  assert.equal(ui.get('driverAvailabilityBtn').disabled, false);
  ui.point();
  assert.equal(ui.pending.at(-1).url, '/api/drivers/d1/location');
});

test('Khi đăng nhập lại, ưu tiên chuyến đang chạy trên máy khác hơn mã chuyến cũ', async () => {
  for (const code of [200, 404]) {
    const ui = setup({ authenticated: false, persistent: new Map([['cloudride_last_ride_id', 'old']]) });
    ui.mockWindow.location = { pathname: '/' };
    ui.login();
    ui.pending.at(-1).reply({ ...savedRide(), id: 'old', status: 'COMPLETED' }, code);
    await flush();
    assert.equal(ui.pending.at(-1).url, '/api/rides?userId=user1');
    ui.pending.at(-1).reply([savedRide()]);
    await flush();
    assert.equal(ui.get('rideStatus').textContent, 'Đã có tài xế nhận chuyến');
  }
});

test('customer cannot cancel IN_PROGRESS ride from tracker', async () => {
  const ui = setup();
  await readyTrip(ui);
  const ride = savedRide();
  ride.status = 'IN_PROGRESS';
  await completeBooking(ui, ride);
  assert.equal(ui.get('cancelActiveRide').hidden, true);
});

test('completed ride shows newRide button and hides cancelActiveRide button', async () => {
  const ui = setup();
  await readyTrip(ui, 'demo');
  const ride = savedRide('demo');
  ride.status = 'COMPLETED';
  ride.payment.status = 'CAPTURED';
  await completeBooking(ui, ride);
  assert.equal(ui.get('newRide').hidden, false);
  assert.equal(ui.get('cancelActiveRide').hidden, true);
  assert.equal(ui.get('ridePaymentStatus').textContent, 'Đã thanh toán giả lập');
});

test('address search and booking remain usable when Leaflet is unavailable', async () => {
  const ui = setup({ mapAvailable: false });
  assert.equal(ui.get('mapStatus').hidden, false);
  assert.equal(ui.get('choosePickup').disabled, true);
  for (const [kind, result] of [['pickup', pickupPlace], ['destination', place]]) {
    ui.searchText(result.name, kind);
    const search = ui.search(kind);
    ui.pending.at(-1).reply({ results: [result] });
    await search;
    firstResult(ui, kind).onclick();
  }
  ui.pending.at(-1).reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  await completeBooking(ui);
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.markers.length, 0);
});

test('identical pickup and destination cancel an earlier quote and never post a new quote', async () => {
  const ui = setup({ respectAbort: false });
  ui.selectTrip();
  ui.point(10.7769, 106.7009);
  assert.equal(ui.pending.length, 1);
  ui.pending[0].reply({ fare: 28000, distanceKm: 2.2 });
  await flush();
  assert.equal(ui.get('book').disabled, true);
  assert.match(ui.get('quoteStatus').textContent, /không được trùng/);
});

test('unserviceable quote disables booking and formats distance in vi-VN locale', async () => {
  const ui = setup();
  ui.selectTrip();
  ui.pending[0].reply({
    fare: 450000,
    distanceKm: 62.45,
    maxDistanceKm: 50,
    durationMin: 80,
    serviceable: false,
    unserviceableReason: 'Quãng đường vượt quá giới hạn 50 km. Vui lòng chọn tuyến ngắn hơn.'
  });
  await flush();
  assert.equal(ui.get('distance').textContent, '62,45 km');
  assert.equal(ui.get('fare').textContent, '450.000 ₫');
  assert.equal(ui.get('retryQuote').hidden, true);
  assert.equal(ui.get('book').disabled, true);
  assert.match(ui.get('quoteStatus').textContent, /50 km/);
});

test('guest can pick points & quote, clicking book prompts login while keeping points intact, then login allows booking', async () => {
  const ui = setup({ authenticated: false });
  await readyTrip(ui, 'demo');
  assert.equal(ui.get('book').disabled, false);

  await ui.get('book').onclick();
  assert.equal(ui.pending.length, 1, 'chưa đăng nhập không gửi POST /api/rides');
  assert.equal(ui.events.some(e => e.type === 'cloudride:require-login'), true);
  assert.match(ui.get('message').textContent, /đăng nhập/);
  assert.equal(ui.get('fare').textContent, '28.000 ₫');
  assert.equal(ui.get('pickupLabel').attributes.title, '10.77690, 106.70090');
  assert.equal(ui.get('destinationLabel').attributes.title, '10.79000, 106.71000');

  ui.login({ id: 'user1', name: 'Nguyễn Văn Khách', role: 'customer' }, 'cust-jwt-123');
  assert.equal(ui.get('message').hidden, true);
  assert.equal(ui.get('fare').textContent, '28.000 ₫');

  const booking = ui.get('book').onclick();
  const req = ui.pending.at(-1);
  assert.equal(req.url, '/api/rides');
  assert.equal(req.headers.authorization, 'Bearer cust-jwt-123');
  assert.deepEqual(req.body, {
    pickup: { lat: 10.7769, lng: 106.7009 },
    destination: { lat: 10.79, lng: 106.71 },
    method: 'demo', expectedFare: 28000
  });
  req.reply({ ...savedRide('demo'), passengerName: 'Nguyễn Văn Khách' });
  await booking;
  assert.equal(ui.get('ride').hidden, false);
  assert.equal(ui.get('ridePassenger').textContent, 'Nguyễn Văn Khách');
});

test('non-customer role cannot post ride, cancel/reload use Bearer token without x-ride-token, and logout clears tracker', async () => {
  const persistent = new Map();
  const driverUi = setup({
    authenticated: true,
    authUser: { id: 'user4', name: 'Nguyễn Minh', role: 'driver' },
    authToken: 'drv-token'
  });
  await readyTrip(driverUi, 'cash');
  await driverUi.get('book').onclick();
  assert.equal(driverUi.pending.length, 1, 'tài xế không được gửi POST /api/rides');
  assert.match(driverUi.get('message').textContent, /khách hàng/);

  const ui = setup({ persistent });
  await readyTrip(ui, 'demo');
  const ride = savedRide('demo');
  await completeBooking(ui, ride);
  assert.equal(persistent.get('cloudride_last_ride_token_v1'), undefined);

  ui.get('cancelActiveRide').onclick();
  const cancelReq = ui.pending.at(-1);
  assert.equal(cancelReq.headers.authorization, 'Bearer test-customer-token');
  assert.equal(cancelReq.headers['x-ride-token'], undefined);
  cancelReq.reply({ ...ride, status: 'CANCELLED', payment: { ...ride.payment, status: 'REFUNDED' } });
  await flush();

  // Tải lại khi chưa đăng nhập -> không gọi /api/rides/:id
  const guestReload = setup({ persistent, authenticated: false });
  assert.equal(guestReload.pending.length, 0);

  // Tải lại khi đã đăng nhập -> gửi Authorization Bearer
  const authReload = setup({ persistent, authenticated: true });
  assert.equal(authReload.pending[0].url, '/api/rides/' + encodeURIComponent(ride.id));
  assert.equal(authReload.pending[0].headers.authorization, 'Bearer test-customer-token');
  authReload.pending[0].reply(ride);
  await flush();
  assert.equal(authReload.get('ride').hidden, false);

  authReload.logout();
  assert.equal(authReload.get('ride').hidden, true);
  assert.equal(authReload.get('bookingForm').hidden, false);
});
