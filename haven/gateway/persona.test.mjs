import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openStore } from './store.mjs';
import { buildModelRequest } from './model.mjs';
import { createLiveRoutes } from './live-routes.mjs';
import { estimatedUsage } from './usage.mjs';

test('sends and regenerations pin their own immutable persona across failure and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'haven-persona-'));
  const path = join(dir, 'chat.sqlite');
  let fail = true;
  const seen = [];
  function open() {
    return openStore(path, { embedder: false, resumePendingOnRead: false, complete(request) {
      seen.push(request.messages[0].content);
      if (fail) throw Error('fixture failure');
      return { text: 'ok' };
    } });
  }
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = store.persona.read();
  assert.equal(first.instructions, '');
  const v2 = store.persona.append({ expectedVersion: 1, instructions: '  stable\ntext  ' });
  assert.throws(() => store.persona.append({ expectedVersion: 1, instructions: 'stale' }), { status: 409 });
  const draft = { requestId: 'send', text: 'hello' };
  await assert.rejects(store.send(draft), { status: 503 });
  store.close();
  store = open();
  store.persona.append({ expectedVersion: 2, instructions: 'version three' });
  fail = false;
  const answer = (await store.send(draft)).messages[1];
  assert.equal(answer.meta.personaVersion, 2);
  assert.equal(answer.meta.personaId, 'adrian');
  assert.equal(seen[0], seen[1]);
  assert.ok(seen[1].startsWith(v2.instructions + '\n'));
  const reroll = { id: answer.id, requestId: 'reroll' };
  fail = true;
  await assert.rejects(store.regenerate(reroll), { status: 503 });
  store.persona.append({ expectedVersion: 3, instructions: 'version four' });
  fail = false;
  const rerolled = await store.regenerate(reroll);
  assert.equal(rerolled.message.meta.personaVersion, 3);
  assert.ok(seen[3].startsWith('version three\n'));
  assert.equal(seen[2], seen[3]);
  assert.equal((await store.regenerate(reroll)).message.meta.personaVersion, 3);
  assert.equal(seen.length, 4);
  store.persona.append({ expectedVersion: 4, instructions: '长'.repeat(40000) });
  await assert.rejects(store.send({ requestId: 'large', text: 'hi' }), { status: 413, message: /完整角色档案/ });
  assert.equal(seen.length, 4);
});

test('wire budget includes the persona and dated instructions before admitting optional material', async t => {
  const model = 'gemini-fixture', sent = [];
  const routes = createLiveRoutes({ baseURL: 'https://fixture.example/v1', model, apiKey: 'fixture-key',
    readCalendar: () => assert.fail('unexpected read'), personalMemory: { listTools: () => [] },
    fetchImpl: async (_, options) => {
      sent.push(JSON.parse(options.body));
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  const store = openStore(':memory:', { embedder: false, modelsForRoute: id => routes.active(id).models });
  t.after(() => store.close());
  routes.setCalendar(store, { route: 'gemini', enabled: true });
  routes.setMemorySource(store, { route: 'gemini', source: 'personal' });
  const personaText = '稳定人设。'.repeat(150);
  const base = buildModelRequest({ model, personaText, messages: [{ from: 'human', text: 'old' },
    { from: 'ai', text: 'reply' }, { from: 'human', text: 'now' }], cacheMode: 'window' });
  const request = { ...base, route: 'gemini' };
  const options = { toolJournal: { read: () => [] } };
  await routes.complete(request, options);
  const [{ messages, tools, prompt_cache_key }] = sent;
  assert.ok(messages[0].content.startsWith(personaText + '\n'));
  assert.ok(messages[0].content.includes('小屋今天是'));
  const minimum = [messages[0], messages.at(-1)];
  const contextBudget = estimatedUsage(minimum, tools).estimatedInputTokens;
  const archive = { hits: [{ text: '旧聊天'.repeat(600), messageId: 7, from: 'human', thread: 'prior' }] };
  const openingMemory = () => ({ status: 'ok', bucketId: 'demo', excerpt: '开窗'.repeat(600) });
  const result = await routes.complete({ ...request, archive, contextBudget }, { ...options, openingMemory });
  assert.deepEqual(result.archiveHits, []);
  assert.equal(result.openingMemory.status, 'budget');
  assert.deepEqual(sent[1].messages, minimum);
  assert.equal(sent[1].prompt_cache_key, prompt_cache_key);
  await assert.rejects(routes.complete({ ...request, contextBudget: estimatedUsage(minimum).estimatedInputTokens - 1 }, options), RangeError);
  assert.equal(sent.length, 2);
});

test('a tool continuation keeps the original prefix when the active persona changes mid-turn', async t => {
  const model = 'gemini-fixture', wire = [];
  let store;
  const routes = createLiveRoutes({ baseURL: 'https://fixture.example/v1', model, apiKey: 'fixture-key',
    readCalendar: () => assert.fail('unexpected read'), personalMemory: { listTools: () => [], surface: () => null },
    fetchImpl: async (_, opts) => {
      wire.push(JSON.parse(opts.body));
      let delta = { content: '完成' }, finish_reason = 'stop';
      if (wire.length === 1) {
        store.persona.append({ expectedVersion: 2, instructions: '下一轮的声音' });
        delta = { tool_calls: [{ id: 'note', type: 'function', function: { name: 'calendar_note',
          arguments: JSON.stringify({ date: '2026-05-20', text: '合成便签' }) } }] };
        finish_reason = 'tool_calls';
      }
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  store = openStore(':memory:', { models: ['iris-demo-a'], complete: routes.complete,
    modelsForRoute: id => routes.active(id).models, enableCalendar: true, embedder: false });
  t.after(() => store.close());
  routes.select(store, { route: 'gemini', model });
  routes.setCalendar(store, { route: 'gemini', enabled: true });
  routes.setMemorySource(store, { route: 'gemini', source: 'personal' });
  store.persona.append({ expectedVersion: 1, instructions: '本轮的声音' });
  const reply = await store.send({ requestId: 'tool-turn', text: '试一张便签' });
  assert.equal(wire.length, 2);
  assert.ok(wire[0].messages[0].content.startsWith('本轮的声音\n'));
  assert.deepEqual(wire[1].messages[0], wire[0].messages[0]);
  assert.equal(reply.messages[1].meta.personaVersion, 2);
  const next = await store.send({ requestId: 'next', text: '继续' });
  assert.equal(next.messages[1].meta.personaVersion, 3);
  assert.ok(wire[2].messages[0].content.startsWith('下一轮的声音\n'));
});
