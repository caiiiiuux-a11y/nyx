import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveRoutes } from './live-routes.mjs';
import { buildModelRequest } from './model.mjs';
import { openStore } from './store.mjs';

test('provider request snapshots before the first reply', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 4, 20, 12) });
  process.env.TZ = 'UTC';
  const model = 'gemini-fixture';
  const captured = new Error('fixture captured');
  let body, offline = false;
  const routes = createLiveRoutes({ baseURL: 'https://fixture.example/v1', model, apiKey: 'fixture-key',
    readCalendar: () => assert.fail('unexpected read'),
    personalMemory: { listTools() {
      if (offline) throw Error('fixture offline');
      return [{ name: 'breath', parameters: { type: 'object', properties: {} } }];
    } },
    fetchImpl: async (_, opts) => { body = JSON.parse(opts.body); throw captured; } });
  const store = openStore(':memory:', { models: ['iris-demo-a'], modelsForRoute: id => routes.active(id).models,
    embedder: false });
  t.after(() => store.close());
  const base = buildModelRequest({ model, messages: [{ from: 'human', text: 'hello' }], cacheMode: 'window' });
  const archive = { hits: [{ thread: 'past', messageId: 7, from: 'human', text: 'sample' }] };
  async function capture(overrides = {}, options = {}) {
    body = undefined;
    await assert.rejects(routes.complete({ ...base, route: 'gemini', ...overrides },
      { toolJournal: { read: () => [] }, ...options }));
    assert.ok(body);
    return body;
  }
  t.assert.snapshot(await capture());
  routes.setCalendar(store, { route: 'gemini', enabled: true });
  t.assert.snapshot(await capture({ storybook: true }));
  t.assert.snapshot(await capture({ calendarDate: '2026-05-19' }));
  routes.setCalendar(store, { route: 'gemini', enabled: false });
  t.assert.snapshot(await capture({ archive, cacheMode: 'auto' }));
  routes.setCalendar(store, { route: 'gemini', enabled: true });
  routes.setMemorySource(store, { route: 'gemini', source: 'personal' });
  const openingMemory = () => ({ status: 'ok', bucketId: 'demo', excerpt: 'opening' });
  t.assert.snapshot(await capture({ archive }, { openingMemory }));
  offline = true;
  t.assert.snapshot(await capture());
});
