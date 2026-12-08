const { setTimeout: wait } = require('node:timers/promises');

function normalizePlaces(data) {
  if (!Array.isArray(data.features)) throw Error('Invalid geocoder response');
  const seen = new Set();
  const results = [];
  for (const feature of data.features) {
    const coordinates = feature?.geometry?.coordinates;
    const p = feature?.properties || {};
    if (feature?.geometry?.type !== 'Point' || !Array.isArray(coordinates)) continue;
    const [lng, lat] = coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
        Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
        typeof p.countrycode !== 'string' || p.countrycode.toUpperCase() !== 'VN') continue;
    const name = [p.name, p.street, p.locality, p.district, p.city, p.county, p.state]
      .find(v => typeof v === 'string' && v.trim());
    if (!name) continue;
    const street = [p.housenumber, p.street].filter(v => typeof v === 'string' && v.trim()).join(' ');
    const parts = [street, p.locality, p.district, p.city || p.county, p.state, p.country]
      .filter(v => typeof v === 'string' && v.trim() && v !== name);
    const address = [...new Set(parts)].join(', ');
    const label = [name, address].filter(Boolean).join(', ');
    const id = `${lat.toFixed(6)},${lng.toFixed(6)},${name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    results.push({ name, address, label, lat, lng });
    if (results.length === 5) break;
  }
  return results;
}

// Forward and reverse lookups share the same provider limit and cache.
function createPlaceSearch({
  fetchImpl = fetch,
  endpoint = process.env.GEOCODER_URL || 'https://photon.komoot.io/api/',
  now = Date.now,
  minIntervalMs = 1000,
  waitImpl = (ms, signal) => wait(ms, undefined, { signal })
} = {}) {
  const cache = new Map();
  let busy = false;
  let lastRequest = -Infinity;
  let lookupQueue = Promise.resolve();
  let lookupPending = 0;
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const cached = key => {
    const hit = cache.get(key);
    return hit && now() - hit.time < 10 * 60 * 1000 ? hit.value : null;
  };
  const remember = (key, value) => {
    cache.set(key, { value, time: now() });
    if (cache.size > 100) cache.delete(cache.keys().next().value);
    return value;
  };
  const waitForProvider = async signal => {
    while (busy || now() - lastRequest < minIntervalMs) {
      await waitImpl(busy ? 100 : Math.max(10, minIntervalMs - (now() - lastRequest)), signal);
      if (signal?.aborted) throw signal.reason;
    }
  };
  const enqueue = async (work, signal) => {
    if (signal?.aborted) throw signal.reason;
    if (lookupPending >= 6) throw fail(429, 'Đang có nhiều lượt tra cứu. Vui lòng chờ một chút.');
    lookupPending++;
    const job = lookupQueue.then(() => {
      if (signal?.aborted) throw signal.reason;
      return work();
    });
    lookupQueue = job.catch(() => {});
    try { return await job; } finally { lookupPending--; }
  };

  async function execute(url, key, signal) {
    busy = true;
    lastRequest = now();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      const error = new Error('Geocoder timed out');
      error.name = 'TimeoutError';
      controller.abort(error);
    }, 10000);
    try {
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': 'CloudRide-EducationalDemo/1.0 (+https://github.com/binhle252/DoAnCloud)' },
        signal: controller.signal
      });
      if (!response.ok) throw Error('Geocoder unavailable');
      const value = { results: normalizePlaces(await response.json()) };
      return remember(key, value);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw fail(controller.signal.reason?.name === 'TimeoutError' ? 504 : 502,
        'Chưa tìm được địa điểm do lỗi kết nối. Vui lòng thử lại hoặc chọn trên bản đồ.');
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
      busy = false;
    }
  }

  const search = async (params, { signal, queued = false } = {}) => {
    const query = (params.get('q') || '').trim().replace(/\s+/g, ' ');
    if (query.length < 2 || query.length > 160) {
      throw fail(400, 'Vui lòng nhập tên hoặc địa chỉ từ 2 đến 160 ký tự.');
    }
    const hasBias = params.has('lat') || params.has('lng');
    const lat = hasBias ? Number(params.get('lat')) : 10.7769;
    const lng = hasBias ? Number(params.get('lng')) : 106.7009;
    if ((hasBias && (!params.get('lat')?.trim() || !params.get('lng')?.trim())) ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw fail(400, 'Tọa độ tìm kiếm không hợp lệ.');
    }
    const key = JSON.stringify(['search', query.toLowerCase(), lat.toFixed(3), lng.toFixed(3)]);
    const hit = cached(key);
    if (hit) return hit;
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      q: query, limit: '5', countrycode: 'VN', lat: String(lat), lon: String(lng)
    }).toString();
    if (queued) {
      return enqueue(async () => {
        const repeated = cached(key);
        if (repeated) return repeated;
        await waitForProvider(signal);
        if (signal?.aborted) throw signal.reason;
        return execute(url, key, signal);
      }, signal);
    }
    if (busy || now() - lastRequest < minIntervalMs) {
      throw fail(429, 'Bạn đang tìm quá nhanh. Vui lòng chờ một chút rồi tìm lại.');
    }
    return execute(url, key, signal);
  };

  search.reverse = async (params, { signal } = {}) => {
    const lat = Number(params.get('lat'));
    const lng = Number(params.get('lng'));
    if (!params.get('lat')?.trim() || !params.get('lng')?.trim() ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw fail(400, 'Tọa độ tra cứu địa chỉ không hợp lệ.');
    }
    if (signal?.aborted) throw signal.reason;
    const key = JSON.stringify(['reverse-v2', lat.toFixed(5), lng.toFixed(5)]);
    const hit = cached(key);
    if (hit) return hit;
    const stages = [
      { radius: 0.1, layers: ['house', 'street'], match: 'nearby' },
      { radius: 1, layers: ['house', 'street'], match: 'nearby' },
      { radius: 5, layers: ['locality', 'district', 'city', 'county', 'state'], match: 'area' }
    ];
    // Queue each radius separately so a new typed search can run before the next fallback.
    for (const stage of stages) {
      if (signal?.aborted) throw signal.reason;
      const stageKey = key + ':' + stage.radius;
      const data = cached(stageKey) || await enqueue(async () => {
        const repeated = cached(stageKey);
        if (repeated) return repeated;
        await waitForProvider(signal);
        const url = new URL(endpoint);
        url.pathname = url.pathname.replace(/\/api\/?$/, '/reverse');
        url.search = new URLSearchParams({ lat: String(lat), lon: String(lng), limit: '1', radius: stage.radius }).toString();
        for (const layer of stage.layers) url.searchParams.append('layer', layer);
        return execute(url, stageKey, signal);
      }, signal);
      if (data.results.length) {
        return remember(key, { results: data.results.map(result => ({
          ...result, match: stage.match, searchRadiusMeters: stage.radius * 1000
        })) });
      }
    }
    return remember(key, { results: [] });
  };
  return search;
}

module.exports = { createPlaceSearch };
