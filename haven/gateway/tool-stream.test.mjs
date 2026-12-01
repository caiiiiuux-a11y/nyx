import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveRoutes } from './live-routes.mjs';
import { openStore, RequestError } from './store.mjs';
import { completeOmbreTurn } from './ombre-tools.mjs';
import { wakeScheduleTool } from './wake.mjs';
import { cancelStream, streamChat } from './stream-chat.mjs';

test('chat alarm booking returns the actual scheduling receipt', async () => {
  const receipt = { name:'wake_schedule', scope:'wake', status:'ok', action:'scheduled', nextWakeAt:'2026-12-01T12:30:00Z' };
  let calls = 0;
  const result = await completeOmbreTurn(
    async () => ++calls === 1 ? { toolCall:{ id:'alarm', name:'wake_schedule', arguments:{ minutes:10 } } } : { text:'已预约' },
    { messages:[{ role:'system', content:'test' }, { role:'user', content:'定闹钟' }] },
    [wakeScheduleTool], async () => ({ receipt, evidence:{ status:'ok' } }),
    { read:() => [], claim:() => true, save() {} }
  );
  assert.deepEqual(result.memoryTool, receipt);
});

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

test('store.regenerate excludes the pre-roll assistant reply from context and history search, and replaces it for later turns', async t => {
  const seenPayloads = [];
  const historyContexts = [];
  let replyCount = 0;
  const model = 'fixture-model';
  const routes = createLiveRoutes({
    baseURL: 'https://fixture.example/v1',
    model,
    apiKey: 'test-only',
    personalMemory: { listTools: () => [], surface: async () => null },
    historySearch: async (args, context) => {
      historyContexts.push(context);
      return { mode: 'lexical', hits: [] };
    },
    fetchImpl: async (_, opts) => {
      const body = JSON.parse(opts.body);
      seenPayloads.push(body);
      replyCount++;
      const text = replyCount === 1 ? '旧回答-绝不可出现在上下文'
        : replyCount === 2 ? '新回答-干净版本' : '第二轮收到';
      return new Response(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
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

  const first = await store.send({ requestId: 'reroll-t1', text: '第一句你好' });
  const firstAiId = first.messages.at(-1).id;
  assert.equal(first.messages.at(-1).text, '旧回答-绝不可出现在上下文');

  const rolled = await store.regenerate({ requestId: 'reroll-r1', id: firstAiId });
  assert.equal(rolled.message.text, '新回答-干净版本');

  // The regenerate payload sent to the model must never include the pre-roll reply.
  assert.ok(!JSON.stringify(seenPayloads[1]).includes('旧回答-绝不可出现在上下文'));

  await store.send({ requestId: 'reroll-t2', text: '接着聊' });
  const nextTurnWire = JSON.stringify(seenPayloads[2]);
  assert.ok(nextTurnWire.includes('新回答-干净版本'));
  assert.ok(!nextTurnWire.includes('旧回答-绝不可出现在上下文'));
});

test('aborting an in-flight store.send cancels upstream fetch immediately and saves no partial reply', async t => {
  const controller = new AbortController();
  let upstreamAborted = false;
  const model = 'fixture-model';
  const routes = createLiveRoutes({
    baseURL: 'https://fixture.example/v1',
    model,
    apiKey: 'test-only',
    fetchImpl: async (_, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        upstreamAborted = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
      controller.abort();
    })
  });

  const store = openStore(':memory:', {
    models: routes.active('mock').models,
    complete: routes.complete,
    modelsForRoute: id => routes.active(id).models,
    resumePendingOnRead: false,
    embedder: false
  });
  t.after(() => store.close());
  routes.select(store, { route: 'gemini', model });

  await assert.rejects(
    store.send({ requestId: 'abort-t1', text: '测试中途停止' }, () => {}, () => {}, controller.signal),
    error => error.name === 'AbortError'
  );
  assert.equal(upstreamAborted, true);
  const history = await store.history();
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].from, 'human');
});

test('structured routing nudges breath_search misses to verbatim_search with 2+2<=4 quota and no fabrication on miss', async () => {
  const seenToolResults = [];
  let memoryCalls = 0;
  let verbatimCalls = 0;
  let round = 0;
  const tools = [
    { name: 'breath_search', scope: 'personal', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'verbatim_search', scope: 'verbatim', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
  ];
  const saved = [];
  const journal = {
    read: () => saved,
    claim: (step, name) => { if (saved[step]) return false; saved[step] = { name, receipt: null }; return true; },
    save: (step, receipt) => { saved[step].receipt = receipt; }
  };

  const result = await completeOmbreTurn(
    async input => {
      round++;
      const lastTool = input.messages.filter(m => m.role === 'tool').at(-1);
      if (lastTool) seenToolResults.push(JSON.parse(lastTool.content));
      if (round === 1) return { toolCall: { id: 'm-1', name: 'breath_search', arguments: { query: '难过' } } };
      if (round === 2) return { toolCall: { id: 'm-2', name: 'breath_search', arguments: { query: '阴影' } } };
      if (round === 3) return { toolCall: { id: 'm-3', name: 'breath_search', arguments: { query: '痛苦' } } };
      if (round === 4) return { toolCall: { id: 'v-1', name: 'verbatim_search', arguments: { query: '以前难过的地方' } } };
      if (round === 5) return { toolCall: { id: 'v-2', name: 'verbatim_search', arguments: { query: '委屈的往事' } } };
      return { text: '记忆库和旧聊天都没有找到这段记录，我先如实告诉你。' };
    },
    { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '回忆一下' }] },
    tools,
    async name => {
      if (name === 'breath_search') {
        memoryCalls++;
        return { text: '没有匹配到相关记忆。' };
      }
      verbatimCalls++;
      return { receipt: { name: 'verbatim_search', scope: 'verbatim', status: 'empty', hits: [], mode: 'hybrid' }, evidence: { hits: [], mode: 'hybrid' } };
    },
    journal
  );

  assert.equal(memoryCalls, 2);
  assert.equal(verbatimCalls, 2);
  assert.equal(seenToolResults[0].routing.status, 'miss');
  assert.equal(seenToolResults[0].routing.next_action, 'verbatim_search');
  assert.equal(seenToolResults[0].routing.attempts, 1);
  assert.equal(seenToolResults[2].skipped, true);
  assert.equal(seenToolResults[2].routing.status, 'insufficient');
  assert.equal(seenToolResults[2].routing.next_action, 'verbatim_search');
  assert.equal(seenToolResults[3].routing.status, 'miss');
  assert.equal(seenToolResults[3].routing.next_action, 'retry_verbatim_search');
  assert.equal(seenToolResults[3].routing.attempts, 1);
  assert.equal(result.text, '记忆库和旧聊天都没有找到这段记录，我先如实告诉你。');
});

test('streamChat leaves response open on pre-first-frame errors so the outer handler returns 400 JSON', async t => {
  const store = openStore(':memory:', { embedder: false });
  t.after(() => store.close());

  const invalid = { requestId: 'invalid-empty', text: '   ' };
  await assert.rejects(store.send(invalid), error => error instanceof RequestError && error.status === 400);

  let ended = false;
  const written = [];
  const res = {
    headersSent: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    write(chunk) { written.push(chunk); },
    end() { ended = true; }
  };

  await assert.rejects(
    streamChat(res, store.send, invalid),
    error => error instanceof RequestError && error.status === 400
  );
  assert.equal(res.headersSent, false);
  assert.equal(ended, false);
  assert.deepEqual(written, []);

  // Cancelling an in-flight stream writes one aborted frame and cleanly closes the response.
  let cancelEnded = false;
  const cancelFrames = [];
  const cancelRes = {
    headersSent: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    write(chunk) { cancelFrames.push(JSON.parse(chunk)); },
    end() { cancelEnded = true; }
  };
  await streamChat(cancelRes, async (input, onText, onEvent, signal) => {
    onEvent({ type: 'status', phase: 'thinking' });
    assert.equal(cancelStream(input.requestId, 'window'), true);
    assert.equal(signal.aborted, true);
    const err = new Error('已停止回复');
    err.name = 'AbortError';
    throw err;
  }, { requestId: 'cancel-live-1', thread: 'window' });
  assert.equal(cancelEnded, true);
  assert.deepEqual(cancelFrames, [{ type: 'status', phase: 'thinking' }, { type: 'aborted' }]);
});

test('user-stopped turn persists stoppedByUser across reload, unblocks new sends, and remains manually retryable', async t => {
  const controller = new AbortController();
  let calls = 0;
  const model = 'fixture-model';
  const routes = createLiveRoutes({
    baseURL: 'https://fixture.example/v1',
    model,
    apiKey: 'test-only',
    fetchImpl: async (_, opts) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
          controller.abort();
        });
      }
      const reply = calls === 2 ? '新消息正常回复' : '手动重试成功';
      return new Response(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      );
    }
  });

  const store = openStore(':memory:', {
    models: routes.active('mock').models,
    complete: routes.complete,
    modelsForRoute: id => routes.active(id).models,
    resumePendingOnRead: false,
    embedder: false
  });
  t.after(() => store.close());
  routes.select(store, { route: 'gemini', model });

  await assert.rejects(
    store.send({ requestId: 'stop-1', text: '先停这条' }, () => {}, () => {}, controller.signal),
    error => error.name === 'AbortError'
  );

  // Reloading history preserves manual retryRequestId while flagging stoppedByUser so the composer stays unlocked.
  const reloaded = await store.history();
  assert.equal(reloaded.messages.length, 1);
  assert.equal(reloaded.messages[0].meta.retryRequestId, 'stop-1');
  assert.equal(reloaded.messages[0].meta.stoppedByUser, true);

  // Sending a new message after reload works right away.
  const next = await store.send({ requestId: 'next-2', text: '发下一条新消息' });
  assert.equal(next.messages.at(-1).text, '新消息正常回复');

  // Manually retrying the earlier stopped turn clears stoppedByUser and completes it.
  const retried = await store.send({ requestId: 'stop-1', text: '先停这条' });
  assert.equal(retried.messages.at(-1).text, '手动重试成功');
  const finalHistory = await store.history();
  assert.equal(finalHistory.messages.find(m => m.text === '先停这条').meta.stoppedByUser, undefined);
});
