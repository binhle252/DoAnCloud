const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPlaceSearch } = require('../places');

const feature = (extra = {}) => ({
  geometry: { type: 'Point', coordinates: [106.69804, 10.77253] },
  properties: { name: 'Chợ Bến Thành', street: 'Lê Lợi', district: 'Bến Thành',
    city: 'Thành phố Hồ Chí Minh', country: 'Việt Nam', countrycode: 'VN' },
  ...extra
});
const params = query => new URLSearchParams({ q: query });

test('place search requests Vietnam results with pickup bias and normalizes coordinates and labels', async () => {
  let calledUrl, calledOptions;
  const search = createPlaceSearch({ fetchImpl: async (url, options) => {
    calledUrl = url; calledOptions = options;
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const result = await search(new URLSearchParams({ q: ' Chợ Bến Thành ', lat: '10.78', lng: '106.7' }));
  assert.equal(calledUrl.searchParams.get('q'), 'Chợ Bến Thành');
  assert.equal(calledUrl.searchParams.get('countrycode'), 'VN');
  assert.equal(calledUrl.searchParams.get('lon'), '106.7');
  assert.match(calledOptions.headers['User-Agent'], /CloudRide/);
  assert.equal(result.results[0].lat, 10.77253);
  assert.equal(result.results[0].lng, 106.69804);
  assert.match(result.results[0].label, /Chợ Bến Thành, Lê Lợi/);
});

test('invalid search input and coordinates are rejected before any provider call', async () => {
  let calls = 0;
  const search = createPlaceSearch({ fetchImpl: () => { calls++; } });
  for (const input of [params('a'), params(' '.repeat(10)), params('a'.repeat(161)),
    new URLSearchParams({ q: 'Chợ Bến Thành', lat: '999', lng: '1' }),
    new URLSearchParams({ q: 'Chợ Bến Thành', lat: '10' })]) {
    await assert.rejects(search(input), error => error.status === 400);
  }
  assert.equal(calls, 0);
});

test('two-letter unfinished words are sent to the geocoder for suggestions', async () => {
  let query;
  const search = createPlaceSearch({ fetchImpl: async url => {
    query = url.searchParams.get('q');
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const result = await search(params('Ch'));
  assert.equal(query, 'Ch');
  assert.equal(result.results[0].name, 'Chợ Bến Thành');
});

test('identical searches are cached, including normalized whitespace and case', async () => {
  let calls = 0;
  let time = 1000;
  const search = createPlaceSearch({ now: () => time, fetchImpl: async () => {
    calls++;
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const first = await search(params('Chợ   Bến Thành'));
  assert.deepEqual(await search(params('chợ bến thành')), first);
  assert.equal(calls, 1);
  time += 10 * 60 * 1000;
  await search(params('Chợ Bến Thành'));
  assert.equal(calls, 2);
});

test('concurrent and rapid uncached searches are limited and recover after the interval', async () => {
  let resolve;
  let time = 1000;
  const search = createPlaceSearch({ now: () => time, fetchImpl: () => new Promise(r => { resolve = r; }) });
  const first = search(params('Chợ Bến Thành'));
  await assert.rejects(search(params('Dinh Độc Lập')), error => error.status === 429);
  resolve({ ok: true, json: async () => ({ features: [] }) });
  await first;
  await assert.rejects(search(params('Dinh Độc Lập')), error => error.status === 429);
  time += 1000;
  const next = search(params('Dinh Độc Lập'));
  resolve({ ok: true, json: async () => ({ features: [] }) });
  await next;
});

test('duplicate, invalid, and non-Vietnam results are excluded', async () => {
  const search = createPlaceSearch({ fetchImpl: async () => ({ ok: true, json: async () => ({
    features: [null, feature(), feature(), feature({ geometry: { type: 'Point', coordinates: [999, 10] } }),
      feature({ properties: { name: 'Other country', countrycode: 'DE' } }),
      feature({ geometry: { type: 'LineString', coordinates: [] } })]
  }) }) });
  const result = await search(params('Chợ Bến Thành'));
  assert.equal(result.results.length, 1);
});

test('provider errors are translated and do not leave subsequent searches blocked', async () => {
  let calls = 0;
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async () => {
    if (++calls === 1) throw Error('Private upstream detail');
    return { ok: true, json: async () => ({ features: [] }) };
  } });
  await assert.rejects(search(params('Chợ Bến Thành')), error =>
    error.status === 502 && !error.message.includes('Private upstream detail'));
  assert.deepEqual(await search(params('Dinh Độc Lập')), { results: [] });
});

test('reverse lookup validates coordinates and uses the Photon reverse endpoint', async () => {
  let calledUrl;
  const search = createPlaceSearch({ endpoint: 'https://geocoder.example/api/', fetchImpl: async url => {
    calledUrl = url;
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  for (const input of [new URLSearchParams(), new URLSearchParams({ lat: '999', lng: '106' }),
    new URLSearchParams({ lat: '10', lng: '' })]) {
    await assert.rejects(search.reverse(input), error => error.status === 400);
  }
  assert.equal(calledUrl, undefined);
  const result = await search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' }));
  assert.equal(calledUrl.pathname, '/reverse');
  assert.equal(calledUrl.searchParams.get('lat'), '10.77');
  assert.equal(calledUrl.searchParams.get('lon'), '106.7');
  assert.equal(calledUrl.searchParams.get('limit'), '1');
  assert.deepEqual(calledUrl.searchParams.getAll('layer'), ['house', 'street']);
  assert.match(result.results[0].label, /Chợ Bến Thành/);
});

test('reverse lookups queue behind forward search, share its rate limit, and use cached addresses', async () => {
  let time = 1000;
  const starts = [];
  const search = createPlaceSearch({ now: () => time,
    waitImpl: async ms => { time += ms; },
    fetchImpl: async () => {
      starts.push(time);
      return { ok: true, json: async () => ({ features: [feature()] }) };
    }
  });
  await search(params('Chợ Bến Thành'));
  await Promise.all([
    search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' })),
    search.reverse(new URLSearchParams({ lat: '10.78', lng: '106.71' }))
  ]);
  assert.deepEqual(starts, [1000, 2000, 3000]);
  await search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' }));
  assert.equal(starts.length, 3);
});

test('cancelled queued reverse lookups never call the provider or block the next lookup', async () => {
  let calls = 0;
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async () => {
    calls++;
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const controller = new AbortController();
  const old = search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' }), { signal: controller.signal });
  controller.abort();
  await assert.rejects(old, error => error.name === 'AbortError');
  assert.equal(calls, 0);
  await search.reverse(new URLSearchParams({ lat: '10.78', lng: '106.71' }));
  assert.equal(calls, 1);
});

test('cancelling an active reverse lookup aborts the provider request and releases the queue', async () => {
  let calls = 0;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async (url, options) => {
    if (++calls === 1) {
      started();
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const controller = new AbortController();
  const old = search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' }), { signal: controller.signal });
  await ready;
  controller.abort();
  await assert.rejects(old, error => error.name === 'AbortError');
  await search.reverse(new URLSearchParams({ lat: '10.78', lng: '106.71' }));
  assert.equal(calls, 2);
});

test('reverse lookup expands beyond 100 metres only when the nearby address is missing', async () => {
  const radii = [];
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async url => {
    const radius = url.searchParams.get('radius');
    radii.push(radius);
    return { ok: true, json: async () => ({ features: radius === '0.1' ? [] : [feature()] }) };
  } });
  const point = new URLSearchParams({ lat: '11.012', lng: '106.495' });
  const result = await search.reverse(point);
  assert.deepEqual(radii, ['0.1', '1']);
  assert.equal(result.results[0].match, 'nearby');
  assert.equal(result.results[0].searchRadiusMeters, 1000);
  assert.deepEqual(await search.reverse(point), result);
  assert.equal(radii.length, 2, 'the completed fallback is cached');
});

test('an area-only result is labelled as approximate and every fallback respects the provider interval', async () => {
  let time = 1000;
  const requests = [];
  const search = createPlaceSearch({ now: () => time, waitImpl: async ms => { time += ms; },
    fetchImpl: async url => {
      requests.push({ radius: url.searchParams.get('radius'), layers: url.searchParams.getAll('layer'), time });
      return { ok: true, json: async () => ({ features: requests.length < 3 ? [] : [feature({
        properties: { locality: 'Ấp Bình Hòa', state: 'Thành phố Hồ Chí Minh', country: 'Việt Nam', countrycode: 'vn' }
      })] }) };
    }
  });
  const result = await search.reverse(new URLSearchParams({ lat: '11.012', lng: '106.495' }));
  assert.deepEqual(requests.map(request => request.radius), ['0.1', '1', '5']);
  assert.deepEqual(requests.map(request => request.time), [1000, 2000, 3000]);
  assert.deepEqual(requests[2].layers, ['locality', 'district', 'city', 'county', 'state']);
  assert.equal(result.results[0].match, 'area');
  assert.equal(result.results[0].searchRadiusMeters, 5000);
  assert.equal(result.results[0].name, 'Ấp Bình Hòa');
});

test('missing data stays explicitly empty after all bounded fallback stages and is cached', async () => {
  let calls = 0;
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async () => {
    calls++;
    return { ok: true, json: async () => ({ features: [] }) };
  } });
  const point = new URLSearchParams({ lat: '11.012', lng: '106.495' });
  assert.deepEqual(await search.reverse(point), { results: [] });
  assert.deepEqual(await search.reverse(point), { results: [] });
  assert.equal(calls, 3);
});

test('cancelling between fallback stages prevents further provider calls', async () => {
  const controller = new AbortController();
  let calls = 0;
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async () => {
    calls++;
    controller.abort();
    return { ok: true, json: async () => ({ features: [] }) };
  } });
  await assert.rejects(search.reverse(new URLSearchParams({ lat: '11.012', lng: '106.495' }),
    { signal: controller.signal }), error => error.name === 'AbortError');
  assert.equal(calls, 1);
});

test('queued suggestions wait for provider capacity and share the interval with reverse lookups', async () => {
  let time = 1000;
  const starts = [];
  const search = createPlaceSearch({ now: () => time, waitImpl: async ms => { time += ms; },
    fetchImpl: async () => {
      starts.push(time);
      return { ok: true, json: async () => ({ features: [feature()] }) };
    }
  });
  await search(params('Chợ Bến Thành'));
  await Promise.all([
    search(params('Dinh Độc Lập'), { queued: true }),
    search.reverse(new URLSearchParams({ lat: '10.77', lng: '106.7' }))
  ]);
  assert.deepEqual(starts, [1000, 2000, 3000]);
});

test('cancelled queued suggestions do not call the provider or block newer text', async () => {
  let calls = 0;
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async () => {
    calls++;
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const controller = new AbortController();
  const old = search(params('Chợ Bến'), { queued: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(old, error => error.name === 'AbortError');
  assert.equal(calls, 0);
  await search(params('Chợ Bến Thành'), { queued: true });
  assert.equal(calls, 1);
});

test('cancelling active suggestions aborts the upstream request and permits a new query', async () => {
  let calls = 0;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const search = createPlaceSearch({ minIntervalMs: 0, fetchImpl: async (url, options) => {
    if (++calls === 1) {
      started();
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
    return { ok: true, json: async () => ({ features: [feature()] }) };
  } });
  const controller = new AbortController();
  const old = search(params('Chợ Bến'), { queued: true, signal: controller.signal });
  await ready;
  controller.abort();
  await assert.rejects(old, error => error.name === 'AbortError');
  await search(params('Chợ Bến Thành'), { queued: true });
  assert.equal(calls, 2);
});

test('a typed search runs between reverse fallback stages while preserving the provider interval', async () => {
  let time = 1000;
  let releaseFirst, started;
  const ready = new Promise(resolve => { started = resolve; });
  const requests = [];
  const search = createPlaceSearch({ now: () => time, waitImpl: async ms => { time += ms; },
    fetchImpl: async url => {
      requests.push({ kind: url.searchParams.get('q') || 'reverse-' + url.searchParams.get('radius'), time });
      if (requests.length === 1) {
        started();
        return new Promise(resolve => { releaseFirst = resolve; });
      }
      return { ok: true, json: async () => ({ features: [feature()] }) };
    }
  });
  const reverse = search.reverse(new URLSearchParams({ lat: '11.012', lng: '106.495' }));
  await ready;
  const forward = search(params('Chợ Bến Thành'), { queued: true });
  releaseFirst({ ok: true, json: async () => ({ features: [] }) });
  await Promise.all([reverse, forward]);
  assert.deepEqual(requests, [
    { kind: 'reverse-0.1', time: 1000 },
    { kind: 'Chợ Bến Thành', time: 2000 },
    { kind: 'reverse-1', time: 3000 }
  ]);
});
