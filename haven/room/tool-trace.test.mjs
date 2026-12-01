import test from 'node:test';
import assert from 'node:assert/strict';
import { liveToolStep, receiptStepTitle, summarizeToolTrace } from './tool-trace.js';

test('liveToolStep formats cozy labels and safe badges for active and finished tool steps', () => {
  assert.deepEqual(liveToolStep({ phase: 'start', name: 'verbatim_search' }), {
    label: '阿川翻了翻旧聊天…', badge: '', done: false, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'start', name: 'verbatim_search', meta: 'time' }), {
    label: '阿川顺着时间翻旧聊天…', badge: '', done: false, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'done', name: 'verbatim_search', status: 'ok', meta: '找到 5 段' }), {
    label: '阿川翻了翻旧聊天', badge: '找到 5 段', done: true, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'done', name: 'calendar_note', status: 'ok', meta: '2026-12-01' }), {
    label: '阿川往日历上贴了张便签', badge: '12-01', done: true, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'done', name: 'breath_search', status: 'error' }), {
    label: '阿川翻了翻记忆库', badge: '未能完成', done: true, failed: true
  });
  assert.deepEqual(liveToolStep({ phase: 'start', name: 'unknown_future_tool' }), {
    label: '阿川正在忙一件小事…', badge: '', done: false, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'start', name: 'web_search' }), {
    label: '阿川上网查了查…', badge: '', done: false, failed: false
  });
  assert.deepEqual(liveToolStep({ phase: 'done', name: 'web_read', status: 'ok', meta: 'art.example' }), {
    label: '阿川读了一篇网页', badge: 'art.example', done: true, failed: false
  });
});

test('summarizeToolTrace deduplicates actions and formats compact pill copy', () => {
  assert.equal(
    summarizeToolTrace([
      { name: 'verbatim_search', status: 'ok' },
      { name: 'verbatim_search', status: 'ok' },
      { name: 'calendar_note', status: 'ok' }
    ]),
    '翻了旧聊天 · 贴了张便签'
  );
  assert.equal(
    summarizeToolTrace([], { name: 'breath', status: 'ok' }, []),
    '想起一段往事'
  );
  assert.equal(
    summarizeToolTrace([], null, [{ excerpt: '测试摘录' }]),
    '参考了旧聊天'
  );
  assert.equal(
    summarizeToolTrace([
      { name: 'verbatim_search' },
      { name: 'breath_search' },
      { name: 'calendar_read' },
      { name: 'calendar_note' }
    ]),
    '翻了旧聊天 · 翻了记忆库 · 翻了日历 等 4 项'
  );
});

test('receiptStepTitle produces readable drawer headings and short dates', () => {
  assert.deepEqual(
    receiptStepTitle({ name: 'verbatim_search', status: 'ok', hits: [{}, {}, {}] }),
    { label: '阿川翻了翻旧聊天', badge: '找到 3 段', failed: false }
  );
  assert.deepEqual(
    receiptStepTitle({ name: 'calendar_note', scope: 'calendar', date: '2026-12-01', status: 'ok' }),
    { label: '阿川往日历上贴了张便签', badge: '12-01', failed: false }
  );
  assert.deepEqual(
    receiptStepTitle({ name: 'breath', status: 'ok' }, true),
    { label: '阿川想起了一段往事', badge: '已浮现', failed: false }
  );
});

test('gatewayRequest dispatches status, tool and text NDJSON frames and stays backward-compatible', async t => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  function ndjsonResponse(frames) {
    const encoder = new TextEncoder();
    const payload = frames.map(f => JSON.stringify(f) + '\n').join('');
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload.slice(0, 35)));
        controller.enqueue(encoder.encode(payload.slice(35)));
        controller.close();
      }
    }), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
  }

  const frames = [
    { type: 'status', phase: 'thinking' },
    { type: 'tool', phase: 'start', id: 'call-1', name: 'verbatim_search', meta: 'time' },
    { type: 'tool', phase: 'done', id: 'call-1', name: 'verbatim_search', status: 'ok', meta: '找到 2 段' },
    { type: 'status', phase: 'writing' },
    { type: 'text', text: '找到啦' },
    { type: 'done', result: { messages: [{ id: 1 }, { id: 2, text: '找到啦' }] } }
  ];

  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/app/send');
    assert.equal(options.headers.Accept, 'application/x-ndjson');
    return ndjsonResponse(frames);
  };

  const { gatewayRequest } = await import('./gateway-adapter.js');
  const seenEvents = [];
  const seenText = [];
  const result = await gatewayRequest('send', { text: '测试' }, {
    onText: chunk => seenText.push(chunk),
    onEvent: event => seenEvents.push(event)
  });

  assert.deepEqual(seenText, ['找到啦']);
  assert.deepEqual(seenEvents, frames.slice(0, 4));
  assert.equal(result.messages[1].text, '找到啦');

  // Backward compatibility: plain function callback still receives text without crashing on tool/status frames.
  const legacyText = [];
  const legacyResult = await gatewayRequest('send', { text: '测试' }, chunk => legacyText.push(chunk));
  assert.deepEqual(legacyText, ['找到啦']);
  assert.equal(legacyResult.messages[1].text, '找到啦');
});

test('gatewayRequest rejects with AbortError on server aborted frame', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(
    JSON.stringify({ type: 'status', phase: 'thinking' }) + '\n' + JSON.stringify({ type: 'aborted' }) + '\n',
    { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } }
  );
  const { gatewayRequest } = await import('./gateway-adapter.js');
  await assert.rejects(
    gatewayRequest('send', { text: '停一下' }, { onText() {}, onEvent() {} }),
    error => error.name === 'AbortError'
  );
});
