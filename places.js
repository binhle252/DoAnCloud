/*
 * FILE NÀY LÀM GÌ?
 *   Kết nối API tìm kiếm địa điểm miễn phí Photon (dữ liệu OpenStreetMap) để hỗ trợ:
 *     1. Tìm kiếm địa điểm theo tên / địa chỉ tại Việt Nam (`search`).
 *     2. Đổi ngược tọa độ ghim trên bản đồ thành tên đường / khu vực (`search.reverse`).
 *
 * KỸ THUẬT QUAN TRỌNG TRONG FILE:
 *   - Bộ nhớ đệm (Cache) 10 phút, tối đa 100 kết quả gần nhất -> giảm gọi lặp ra mạng ngoài.
 *   - Hàng đợi giãn cách (Queue + Throttle >= 1 giây/lượt) -> tránh gửi dồn dập khiến Photon chặn IP.
 *   - Tìm địa chỉ ngược qua 3 vòng bán kính mở rộng (100m -> 1km -> 5km) để ưu tiên tên đường gần nhất.
 */

const { setTimeout: wait } = require('node:timers/promises');

// ==================== 1. CHUẨN HÓA KẾT QUẢ TỪ PHOTON ====================

// Các cấp hành chính rộng không phải địa chỉ/địa điểm đón cụ thể (tránh ghim rơi giữa TP/Quận)
const BROAD_AREA_TYPES = new Set([
  'country',
  'state',
  'province',
  'city',
  'county',
  'district',
  'suburb',
  'quarter',
  'municipality',
  'locality',
  'administrative'
]);

function isBroadAdministrativeArea(props, placeName) {
  const type = typeof props.type === 'string' ? props.type.toLowerCase() : '';
  const osmKey = typeof props.osm_key === 'string' ? props.osm_key.toLowerCase() : '';
  const osmValue = typeof props.osm_value === 'string' ? props.osm_value.toLowerCase() : '';
  if (osmKey === 'boundary') return true;
  if (BROAD_AREA_TYPES.has(type)) return true;
  if (osmKey === 'place' && BROAD_AREA_TYPES.has(osmValue)) return true;

  const hasSpecificStreet =
    (typeof props.street === 'string' && props.street.trim()) ||
    (typeof props.housenumber === 'string' && props.housenumber.trim());
  const normalizedName = placeName.trim().toLowerCase();
  const adminMatches = [props.city, props.state, props.county, props.district, props.country]
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim().toLowerCase());
  if (!hasSpecificStreet && adminMatches.includes(normalizedName)) return true;

  return false;
}

/**
 * Chuyển đổi dữ liệu GeoJSON phức tạp của Photon thành mảng tối đa 5 địa điểm gọn nhẹ:
 * `{ name, address, label, lat, lng }`, chỉ lấy các điểm dạng Point nằm tại Việt Nam (`VN`).
 */
function normalizePlaces(data, { excludeBroadAreas = false } = {}) {
  if (!Array.isArray(data.features)) throw Error('Invalid geocoder response');

  const seen = new Set();
  const results = [];

  for (const feature of data.features) {
    const coordinates = feature?.geometry?.coordinates;
    const props = feature?.properties || {};
    if (feature?.geometry?.type !== 'Point' || !Array.isArray(coordinates)) continue;

    // GeoJSON lưu tọa độ theo thứ tự [kinh độ lng, vĩ độ lat]
    const [lng, lat] = coordinates;
    const isValidCoord = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const isVietnam = typeof props.countrycode === 'string' && props.countrycode.toUpperCase() === 'VN';
    if (!isValidCoord || !isVietnam) continue;

    const placeName = [props.name, props.street, props.locality, props.district, props.city, props.county, props.state]
      .find(v => typeof v === 'string' && v.trim());
    if (!placeName) continue;
    if (excludeBroadAreas && isBroadAdministrativeArea(props, placeName)) continue;

    const street = [props.housenumber, props.street].filter(v => typeof v === 'string' && v.trim()).join(' ');
    const parts = [street, props.locality, props.district, props.city || props.county, props.state, props.country]
      .filter(v => typeof v === 'string' && v.trim() && v !== placeName);
    const address = [...new Set(parts)].join(', ');
    const label = [placeName, address].filter(Boolean).join(', ');

    // Loại bỏ kết quả trùng lặp cùng tọa độ và tên
    const uniqueKey = `${lat.toFixed(6)},${lng.toFixed(6)},${placeName}`;
    if (seen.has(uniqueKey)) continue;
    seen.add(uniqueKey);

    results.push({ name: placeName, address, label, lat, lng });
    if (results.length === 5) break;
  }

  return results;
}

// ==================== 2. TẠO BỘ TÌM KIẾM CÓ CACHE & HÀNG ĐỢI ====================

// Tìm kiếm xuôi và tra địa chỉ ngược dùng chung giới hạn tốc độ và bộ nhớ đệm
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

  const createHttpError = (status, message) => Object.assign(new Error(message), { status });

  // Đọc từ cache (chỉ hợp lệ trong 10 phút)
  const getCachedLookup = key => {
    const hit = cache.get(key);
    return hit && now() - hit.time < 10 * 60 * 1000 ? hit.value : null;
  };

  // Lưu kết quả vào cache, giữ tối đa 100 mục (xóa mục cũ nhất nếu đầy)
  const saveCachedLookup = (key, value) => {
    cache.set(key, { value, time: now() });
    if (cache.size > 100) cache.delete(cache.keys().next().value);
    return value;
  };

  // Chờ đủ khoảng giãn cách `minIntervalMs` trước khi gọi sang máy chủ Photon
  const waitForProvider = async signal => {
    while (busy || now() - lastRequest < minIntervalMs) {
      await waitImpl(busy ? 100 : Math.max(10, minIntervalMs - (now() - lastRequest)), signal);
      if (signal?.aborted) throw signal.reason;
    }
  };

  // Đưa yêu cầu vào hàng đợi tuần tự (tối đa 6 yêu cầu chờ cùng lúc, vượt quá trả HTTP 429)
  const enqueue = async (work, signal) => {
    if (signal?.aborted) throw signal.reason;
    if (lookupPending >= 6) throw createHttpError(429, 'Đang có nhiều lượt tra cứu. Vui lòng chờ một chút.');

    lookupPending++;
    const job = lookupQueue.then(() => {
      if (signal?.aborted) throw signal.reason;
      return work();
    });
    lookupQueue = job.catch(() => {});

    try {
      return await job;
    } finally {
      lookupPending--;
    }
  };

  // Thực thi lệnh gọi mạng sang Photon, có gắn timeout 10 giây và hỗ trợ hủy giữa chừng
  async function fetchFromGeocoder(url, key, signal, { excludeBroadAreas = false } = {}) {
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
      const value = { results: normalizePlaces(await response.json(), { excludeBroadAreas }) };
      return saveCachedLookup(key, value);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw createHttpError(
        controller.signal.reason?.name === 'TimeoutError' ? 504 : 502,
        'Chưa tìm được địa điểm do lỗi kết nối. Vui lòng thử lại hoặc chọn trên bản đồ.'
      );
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
      busy = false;
    }
  }

  // ==================== 3. TÌM ĐỊA ĐIỂM THEO TỪ KHÓA ====================

  const search = async (params, { signal, queued = false } = {}) => {
    const query = (params.get('q') || '').trim().replace(/\s+/g, ' ');
    if (query.length < 2 || query.length > 160) {
      throw createHttpError(400, 'Vui lòng nhập tên hoặc địa chỉ từ 2 đến 160 ký tự.');
    }

    // Nếu người dùng đã chọn điểm còn lại thì ưu tiên gợi ý gần tọa độ đó; mặc định lấy trung tâm TP.HCM
    const hasBias = params.has('lat') || params.has('lng');
    const lat = hasBias ? Number(params.get('lat')) : 10.7769;
    const lng = hasBias ? Number(params.get('lng')) : 106.7009;
    if (
      (hasBias && (!params.get('lat')?.trim() || !params.get('lng')?.trim())) ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      throw createHttpError(400, 'Tọa độ tìm kiếm không hợp lệ.');
    }

    const key = JSON.stringify(['search', query.toLowerCase(), lat.toFixed(3), lng.toFixed(3)]);
    const hit = getCachedLookup(key);
    if (hit) return hit;

    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      q: query,
      limit: '8',
      countrycode: 'VN',
      lat: String(lat),
      lon: String(lng)
    }).toString();

    if (queued) {
      return enqueue(async () => {
        const repeated = getCachedLookup(key);
        if (repeated) return repeated;
        await waitForProvider(signal);
        if (signal?.aborted) throw signal.reason;
        return fetchFromGeocoder(url, key, signal, { excludeBroadAreas: true });
      }, signal);
    }

    if (busy || now() - lastRequest < minIntervalMs) {
      throw createHttpError(429, 'Bạn đang tìm quá nhanh. Vui lòng chờ một chút rồi tìm lại.');
    }
    return fetchFromGeocoder(url, key, signal, { excludeBroadAreas: true });
  };

  // ==================== 4. ĐỔI TỌA ĐỘ THÀNH ĐỊA CHỈ (REVERSE GEOCODE) ====================

  search.reverse = async (params, { signal } = {}) => {
    const lat = Number(params.get('lat'));
    const lng = Number(params.get('lng'));
    if (
      !params.get('lat')?.trim() ||
      !params.get('lng')?.trim() ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      throw createHttpError(400, 'Tọa độ tra cứu địa chỉ không hợp lệ.');
    }

    if (signal?.aborted) throw signal.reason;
    const key = JSON.stringify(['reverse-v2', lat.toFixed(5), lng.toFixed(5)]);
    const hit = getCachedLookup(key);
    if (hit) return hit;

    // Quét lần lượt 3 bán kính tăng dần: sát ghim 100m -> đường phố 1km -> khu vực 5km
    const stages = [
      { radius: 0.1, layers: ['house', 'street'], match: 'nearby' },
      { radius: 1, layers: ['house', 'street'], match: 'nearby' },
      { radius: 5, layers: ['locality', 'district', 'city', 'county', 'state'], match: 'area' }
    ];

    // Xếp hàng từng vòng tìm kiếm riêng để nếu có từ khóa gõ mới thì được chen ngang sớm hơn
    for (const stage of stages) {
      if (signal?.aborted) throw signal.reason;
      const stageKey = key + ':' + stage.radius;
      const data =
        getCachedLookup(stageKey) ||
        (await enqueue(async () => {
          const repeated = getCachedLookup(stageKey);
          if (repeated) return repeated;
          await waitForProvider(signal);
          const url = new URL(endpoint);
          url.pathname = url.pathname.replace(/\/api\/?$/, '/reverse');
          url.search = new URLSearchParams({
            lat: String(lat),
            lon: String(lng),
            limit: '1',
            radius: stage.radius
          }).toString();
          for (const layer of stage.layers) url.searchParams.append('layer', layer);
          return fetchFromGeocoder(url, stageKey, signal);
        }, signal));

      if (data.results.length) {
        return saveCachedLookup(key, {
          results: data.results.map(result => ({
            ...result,
            match: stage.match,
            searchRadiusMeters: stage.radius * 1000
          }))
        });
      }
    }

    return saveCachedLookup(key, { results: [] });
  };

  return search;
}

module.exports = { createPlaceSearch };
