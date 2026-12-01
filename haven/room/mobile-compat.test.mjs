import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { randomUUIDv4, stableDigestHex } from './random-id.js';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('mobile crypto fallbacks match UUIDv4 and SHA-256 across origins', async () => {
  let randomCalls = 0;
  const id = randomUUIDv4({ getRandomValues(bytes) { randomCalls++; bytes.fill(0xab); return bytes; } });
  assert.match(id, uuidV4);
  assert.equal(id[14], '4');
  assert.ok(/[89ab]/i.test(id[19]));
  assert.equal(randomCalls, 1);
  assert.throws(() => randomUUIDv4({}), /Secure random values/);

  const samples = [
    new Uint8Array(),
    new TextEncoder().encode('synthetic pocket message'),
    new TextEncoder().encode('中文、emoji 🌤️ and multiple SHA-256 blocks '.repeat(100))
  ];
  for (const bytes of samples) {
    const expected = createHash('sha256').update(bytes).digest('hex');
    assert.equal(await stableDigestHex(bytes, {}), expected);
    if (globalThis.crypto?.subtle?.digest) assert.equal(await stableDigestHex(bytes), expected);
  }
});

test('revocation races cannot restore a cleared location or weather cache', async t => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedFetch = globalThis.fetch;
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete globalThis.navigator;
    globalThis.fetch = savedFetch;
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: { isSecureContext: true } });
  let permission;
  let geoCalls = 0, success, failure;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    permissions: { query: async () => permission },
    geolocation: { getCurrentPosition(onSuccess, onFailure) { geoCalls++; success = onSuccess; failure = onFailure; } }
  } });
  globalThis.fetch = async () => { throw new Error('Unexpected real fetch'); };

  // An explicit send starts the permission request, but its serialized snapshot
  // remains time-only even if location resolves during the batching window.
  const duringLocation = { state: 'prompt', onchange: null };
  permission = duringLocation;
  const firstHelper = await import('./device-context.js?race-location=' + Date.now());
  await firstHelper.prewarmDeviceContext();
  assert.equal(geoCalls, 0, 'prompt permission must not warm on page open');
  const firstSnapshot = firstHelper.captureDeviceContext();
  assert.ok(Object.isFrozen(firstSnapshot));
  const sentBytes = JSON.stringify(firstSnapshot);
  assert.equal(firstSnapshot.locationPending, true);
  assert.equal(Object.hasOwn(firstSnapshot, 'latitude'), false);
  duringLocation.state = 'denied';
  duringLocation.onchange();
  success({ coords: { latitude: 37.77493, longitude: -122.41942 } });
  await tick();
  assert.equal(JSON.stringify(firstSnapshot), sentBytes, 'asynchronous location rewrote the current turn');
  assert.equal(firstHelper.captureDeviceContext().latitude, undefined, 'location callback restored a revoked cache');

  // A second helper begins with an existing grant. Revoke while the weather
  // request is outstanding; its late response must not repopulate the cache.
  const duringWeather = { state: 'granted', onchange: null };
  permission = duringWeather;
  geoCalls = 0;
  success = undefined;
  let finishWeather;
  let weatherCalls = 0;
  globalThis.fetch = async () => {
    weatherCalls++;
    return { ok: true, json: () => new Promise(resolve => { finishWeather = resolve; }) };
  };
  const secondHelper = await import('./device-context.js?race-weather=' + Date.now());
  await secondHelper.prewarmDeviceContext();
  assert.equal(geoCalls, 1, 'an existing grant should prewarm without prompting');
  success({ coords: { latitude: 1.3521, longitude: 103.8198 } });
  await tick();
  assert.equal(weatherCalls, 1);
  duringWeather.state = 'denied';
  duringWeather.onchange();
  finishWeather({ city: 'Synthetic late city', temperature: 20, code: 3, observed: new Date().toISOString() });
  await tick();
  const afterRevocation = secondHelper.captureDeviceContext();
  assert.equal(Object.hasOwn(afterRevocation, 'latitude'), false);
  assert.equal(Object.hasOwn(afterRevocation, 'city'), false);
  assert.equal(geoCalls, 1, 'revoked permission must not start another lookup');
});
