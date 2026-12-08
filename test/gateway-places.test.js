const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('merged Gateway serves search/reverse, caches results and preserves API method/error handling', async () => {
  const calls = [];
  const provider = http.createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ features: [{
      geometry: { type: 'Point', coordinates: [106.69804, 10.77253] },
      properties: { name: 'Chợ Bến Thành', city: 'Thành phố Hồ Chí Minh', countrycode: 'VN' }
    }] }));
  });
  let child;
  try {
    const providerPort = await listen(provider);
    const reservation = http.createServer();
    const gatewayPort = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    child = spawn(process.execPath, ['gateway.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(gatewayPort), GEOCODER_URL: `http://127.0.0.1:${providerPort}/api/` },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let logs = '';
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
    const request = async (route, method = 'GET') => {
      const res = await fetch(`http://127.0.0.1:${gatewayPort}${route}`, { method, signal: AbortSignal.timeout(3000) });
      return { status: res.status, headers: res.headers, data: await res.json() };
    };
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { ready = (await request('/health')).status === 200; } catch { /* wait for listen */ }
      if (ready || child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);
    const query = '/api/places?q=' + encodeURIComponent('Chợ Bến Thành');
    const search = await request(query);
    assert.equal(search.status, 200);
    assert.equal(search.data.results[0].name, 'Chợ Bến Thành');
    assert.equal(search.data.results[0].lat, 10.77253);
    assert.match(calls[0], /countrycode=VN/);
    assert.deepEqual((await request(query)).data, search.data);
    assert.equal(calls.length, 1, 'repeated query uses the Gateway cache');
    const reverse = await request('/api/places/reverse?lat=10.77253&lng=106.69804');
    assert.equal(reverse.status, 200);
    assert.equal(reverse.data.results[0].name, 'Chợ Bến Thành');
    assert.match(calls[1], /^\/reverse\?/);
    assert.equal((await request('/api/places?q=x')).status, 400);
    assert.equal((await request('/api/places/reverse?lat=999&lng=0')).status, 400);
    for (const route of [query, '/api/places/reverse?lat=10&lng=106']) {
      const rejected = await request(route, 'POST');
      assert.equal(rejected.status, 405);
      assert.equal(rejected.headers.get('allow'), 'GET');
    }
    assert.equal((await request('/api/payments')).status, 404);
  } finally {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  }
});
