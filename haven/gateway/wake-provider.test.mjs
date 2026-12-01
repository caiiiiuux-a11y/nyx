import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveRoutes } from './live-routes.mjs';
import { buildSystemMessage } from './system-message.mjs';

const persona = { instructions: '我是阿川。' };
const card = { now: '2026-12-01T12:00:00+08:00', lastWakeAction: 'quiet', waitingForReply: false };
const input = { thread: 'fixture-room', route: 'gemini', model: 'fixture-model', persona, card };

function response(args) {
  const delta = { tool_calls: [{ id: 'wake-fixture', index: 0, type: 'function',
    function: { name: 'wake_decision', arguments: JSON.stringify(args) } }] };
  const events = [{ choices: [{ delta, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 90, completion_tokens: 22 } }];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('wake uses the selected provider in one bounded turn with its stable persona and only the card', async () => {
  const requested = [];
  const routes = createLiveRoutes({ baseURL: 'https://fixture.example/v1', apiKey: 'fixture-secret', model: input.model,
    async fetchImpl(url, options) {
      requested.push({ href: url.href, headers: options.headers, payload: JSON.parse(options.body) });
      return response({ action: 'note', text: ' 晚上见。 ', nextWakeAt: '2026-12-01T21:00:00+08:00', waitForUser: false, reason: '留张便签' });
    } });
  const { usage, ...decision } = await routes.decideWake({ ...input, chatBubbles: true, cacheMode: 'window' });
  assert.deepEqual(decision, { action: 'note', text: '晚上见。', nextWakeAt: '2026-12-01T13:00:00.000Z', waitForUser: false, reason: '留张便签' });
  assert.equal(usage.inputTokens, 90);
  assert.equal(usage.outputTokens, 22);
  assert.equal(requested.length, 1);
  const [{ href, headers, payload }] = requested;
  assert.equal(href, 'https://fixture.example/v1/chat/completions');
  assert.equal(headers.Authorization, 'Bearer fixture-secret');
  assert.equal(payload.model, input.model);
  assert.equal(payload.prompt_cache_key, 'haven-wake:fixture-room');
  assert.equal(payload.max_tokens, 1024);
  assert.equal(payload.messages.length, 2);
  assert.deepEqual(payload.messages[0], buildSystemMessage(undefined, { personaText: persona.instructions, chatBubbles: true }));
  assert.equal(payload.messages[1].role, 'user');
  assert.ok(payload.messages[1].content.endsWith(JSON.stringify(card)));
  assert.deepEqual(payload.tools.map(tool => tool.function.name), ['wake_decision']);
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'wake_decision' } });
});

test('invalid wake decisions fail without a second upstream request and the mock wakes locally', async () => {
  const invalid = [{ action: 'message', text: ' ' }, { action: 'quiet', nextWakeAt: 'tomorrow' }, { action: 'bad' }];
  let requests = 0;
  const routes = createLiveRoutes({ baseURL: 'https://fixture.example/v1', apiKey: 'fixture-secret', model: input.model,
    async fetchImpl() { return response(invalid[requests++]); } });
  for (let n = 0; n < invalid.length; n++) await assert.rejects(routes.decideWake(input), { status: 503 });
  assert.equal((await routes.decideWake({ ...input, route: 'mock', model: 'iris-demo-a' })).action, 'quiet');
  await assert.rejects(routes.decideWake({ ...input, card: { oversized: '灵'.repeat(1500) } }), { status: 400 });
  assert.equal(requests, invalid.length);
});
