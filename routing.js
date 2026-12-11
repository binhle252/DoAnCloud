/*
 * FILE NÀY LÀM GÌ?
 *   Tính toán lộ trình thực tế qua OSRM (Open Source Routing Machine trên dữ liệu OpenStreetMap):
 *     1. Lấy quãng đường (km), thời gian dự kiến (phút) và danh sách tọa độ vẽ tuyến đường phố.
 *     2. Có bộ nhớ đệm (cache) 10 phút và tự chuyển sang ước tính Haversine nếu OSRM mất mạng / chậm.
 *     3. Nội suy vị trí xe mô phỏng dọc theo polyline dựa trên tiến độ thời gian từ máy chủ.
 */

const { calculateDistanceKm } = (() => {
  const toRadian = deg => (deg * Math.PI) / 180;
  function calcHaversineKm(pointA, pointB) {
    const dLat = toRadian(pointB.lat - pointA.lat);
    const dLng = toRadian(pointB.lng - pointA.lng);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRadian(pointA.lat)) * Math.cos(toRadian(pointB.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(h));
  }
  return { calculateDistanceKm: calcHaversineKm };
})();

function calculateEstimatedRoute(from, to) {
  const straightKm = calculateDistanceKm(from, to);
  const km = Math.max(0.5, Number((straightKm * 1.25).toFixed(2)));
  const durationMin = Math.max(1, Math.ceil((km / 25) * 60));
  return {
    distanceKm: km,
    durationMin,
    coordinates: [
      [from.lat, from.lng],
      [to.lat, to.lng]
    ],
    source: 'estimated'
  };
}

function downsampleCoordinates(coords, maxPoints = 100) {
  if (!Array.isArray(coords) || coords.length <= maxPoints) return coords;
  const result = [coords[0]];
  const step = (coords.length - 1) / (maxPoints - 1);
  for (let i = 1; i < maxPoints - 1; i++) {
    result.push(coords[Math.round(i * step)]);
  }
  result.push(coords[coords.length - 1]);
  return result;
}

/**
 * Nội suy tọa độ { lat, lng } tại tỉ lệ tiến độ `progress` (0 -> 1) dọc theo polyline `[[lat, lng], ...]`.
 */
function interpolateAlongPolyline(coordinates, progress) {
  const clamped = Math.max(0, Math.min(1, Number(progress) || 0));
  if (!Array.isArray(coordinates) || coordinates.length === 0) return null;
  if (coordinates.length === 1 || clamped <= 0) {
    return { lat: coordinates[0][0], lng: coordinates[0][1] };
  }
  const last = coordinates[coordinates.length - 1];
  if (clamped >= 1) {
    return { lat: last[0], lng: last[1] };
  }

  const segLengths = [];
  let totalLength = 0;
  for (let i = 0; i < coordinates.length - 1; i++) {
    const [lat1, lng1] = coordinates[i];
    const [lat2, lng2] = coordinates[i + 1];
    const len = calculateDistanceKm({ lat: lat1, lng: lng1 }, { lat: lat2, lng: lng2 });
    segLengths.push(len);
    totalLength += len;
  }

  if (totalLength <= 0) {
    return { lat: last[0], lng: last[1] };
  }

  let target = clamped * totalLength;
  for (let i = 0; i < segLengths.length; i++) {
    const segLen = segLengths[i];
    if (target <= segLen || i === segLengths.length - 1) {
      const ratio = segLen > 0 ? Math.min(1, target / segLen) : 0;
      const [lat1, lng1] = coordinates[i];
      const [lat2, lng2] = coordinates[i + 1];
      return {
        lat: Number((lat1 + (lat2 - lat1) * ratio).toFixed(6)),
        lng: Number((lng1 + (lng2 - lng1) * ratio).toFixed(6))
      };
    }
    target -= segLen;
  }
  return { lat: last[0], lng: last[1] };
}

function createRouteService({
  fetchImpl = fetch,
  baseUrl = process.env.OSRM_URL || 'https://router.project-osrm.org',
  timeoutMs = Number(process.env.OSRM_TIMEOUT_MS || 4500),
  now = Date.now,
  disabled = process.env.DISABLE_OSRM === '1'
} = {}) {
  const cache = new Map();
  const cleanBaseUrl = String(baseUrl || 'https://router.project-osrm.org').trim().replace(/\/+$/, '');

  const makeKey = (from, to) =>
    `${Number(from.lat).toFixed(5)},${Number(from.lng).toFixed(5)}->${Number(to.lat).toFixed(5)},${Number(to.lng).toFixed(5)}`;

  async function getRoute(from, to) {
    if (disabled) {
      return calculateEstimatedRoute(from, to);
    }

    const key = makeKey(from, to);
    const hit = cache.get(key);
    if (hit && now() - hit.time < 10 * 60 * 1000) {
      return hit.value;
    }

    const url =
      `${cleanBaseUrl}/route/v1/driving/` +
      `${from.lng},${from.lat};${to.lng},${to.lat}` +
      `?overview=full&geometries=geojson`;

    try {
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': 'CloudRide-EducationalDemo/1.0' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) throw Error(`OSRM HTTP ${response.status}`);
      const data = await response.json();
      const route = Array.isArray(data?.routes) ? data.routes[0] : null;
      const rawCoords = route?.geometry?.coordinates;
      if (!route || !Number.isFinite(route.distance) || !Array.isArray(rawCoords) || rawCoords.length < 2) {
        throw Error('Invalid OSRM route');
      }

      const distanceKm = Math.max(0.5, Number((route.distance / 1000).toFixed(2)));
      const durationMin = Math.max(1, Math.ceil((Number(route.duration) || (distanceKm / 25) * 3600) / 60));
      const latLngCoords = downsampleCoordinates(
        rawCoords
          .filter(pt => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
          .map(([lng, lat]) => [lat, lng]),
        100
      );

      if (latLngCoords.length < 2) {
        throw Error('Empty OSRM geometry');
      }

      const result = {
        distanceKm,
        durationMin,
        coordinates: latLngCoords,
        source: 'osrm'
      };
      cache.set(key, { value: result, time: now() });
      if (cache.size > 100) cache.delete(cache.keys().next().value);
      return result;
    } catch {
      return calculateEstimatedRoute(from, to);
    }
  }

  return { getRoute };
}

module.exports = {
  calculateDistanceKm,
  calculateEstimatedRoute,
  createRouteService,
  interpolateAlongPolyline
};
