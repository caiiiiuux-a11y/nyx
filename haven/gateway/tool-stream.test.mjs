import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveRoutes } from './live-routes.mjs';
import { openStore } from './store.mjs';
import { completeOmbreTurn } from './ombre-tools.mjs';

test('store.send streams real-time opening, status, tool start/done and text events without leaking raw queries', async t => {
  const events = [];
  const chunks = [];
  const model = 'fixture-model';
  const routes = createLiveRoutes({
    baseURL: 'https://fixture.example/v1',
    model,
    apiKey: 'test-only',
    personalMemory: {
      listTools: () => [],
      surface: async () => ({ bucketId: 'b-1', excerpt: '私密测试摘录' })
    },
    historySearch: async () => ({
      mode: 'time',
      hits: [{
        source: 'export',
        thread: 'fixture-t',
        start_time: '2026-11-30 09:00',
        end_time: '2026-11-30 09:05',
        timezone: 'Asia/Singapore',
        messages: [{ id: 10, role: 'user', text: '合成对话内容', file: 'f.json', pointer: '/0' }]
      }]
    }),
    fetchImpl: async (_, opts) => {
      const body = JSON.parse(opts.body);
      const last = body.messages.at(-1);
      const needsTool = last.role === 'user';
      const delta = needsTool
        ? { tool_calls: [{ id: 'c-1', type: 'function', function: { name: 'verbatim_search', arguments: '{"start_time":"2026-11-30"}' } }] }
        : { content: '查好了，昨晚我们聊了台灯。' };
      const finish = needsTool ? 'tool_calls' : 'stop';
      return new Response(
        'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      );
    }
  });

  const store = openStore(':memory:', {
    models: routes.active('mock').models,
    complete: routes.complete,
    modelsForRoute: id => routes.active(id).models,
    unifiedRecall: () => true,
    embedder: false
  });
  t.after(() => store.close());

  routes.select(store, { route: 'gemini', model });
  routes.setMemorySource(store, { route: 'gemini', source: 'personal' });

  await store.send(
    { requestId: 'stream-trace-1', text: '昨天上午聊了什么？' },
    text => chunks.push(text),
    event => events.push(event)
  );

  assert.deepEqual(chunks, ['查好了，昨晚我们聊了台灯。']);
  assert.deepEqual(events, [
    { type: 'tool', phase: 'start', id: 'opening-breath', name: 'opening_breath', scope: 'personal' },
    { type: 'tool', phase: 'done', id: 'opening-breath', name: 'opening_breath', scope: 'personal', status: 'ok' },
    { type: 'status', phase: 'thinking' },
    { type: 'tool', phase: 'start', id: 'c-1', name: 'verbatim_search', scope: 'verbatim', meta: 'time' },
    { type: 'tool', phase: 'done', id: 'c-1', name: 'verbatim_search', scope: 'verbatim', status: 'ok', meta: '找到 1 段' },
    { type: 'status', phase: 'writing' }
  ]);
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes('私密测试摘录'));
  assert.ok(!serialized.includes('合成对话内容'));
});

test('completeOmbreTurn emits done events for already-saved tools when replaying an interrupted turn', async () => {
  const events = [];
  const savedRecord = {
    call: { id: 'saved-call', name: 'calendar_note', arguments: { date: '2026-12-01', text: '合成便签' } },
    receipt: { name: 'calendar_note', scope: 'calendar', date: '2026-12-01', status: 'ok', output: '合成便签' },
    evidence: { posted: true }
  };
  const result = await completeOmbreTurn(
    async () => ({ text: '已经贴好便签啦。' }),
    {
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '贴一下' }],
      onEvent: event => events.push(event)
    },
    [],
    () => assert.fail('saved tool should not re-execute'),
    {
      read: () => [{ name: 'calendar_note', receipt: savedRecord }],
      claim: () => assert.fail()
    }
  );

  assert.equal(result.text, '已经贴好便签啦。');
  assert.deepEqual(events, [
    { type: 'tool', phase: 'done', id: 'saved-call', name: 'calendar_note', scope: 'calendar', status: 'ok', meta: '2026-12-01' },
    { type: 'status', phase: 'writing' }
  ]);
});
