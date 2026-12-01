import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebTools, extractReadableText, isBlockedIp, parseBingRss, parseDuckDuckGoHtml, validatePublicUrl } from './web-tools.mjs';
import { createLiveRoutes } from './live-routes.mjs';
import { openStore } from './store.mjs';

test('SSRF guards block loopback, private LAN, metadata, IPv6 private, DNS rebinding and internal redirects', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.20', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.equal(isBlockedIp(ip), true, ip + ' must be blocked');
  }
  assert.equal(isBlockedIp('93.184.216.34'), false);
  assert.equal(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946'), false);

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const rebindLookup = async () => [{ address: '127.0.0.1', family: 4 }];

  for (const bad of ['http://127.0.0.1:4194', 'http://localhost:8002', 'http://192.168.1.10', 'http://198.18.0.52', 'http://[::1]:8839', 'http://secret.local', 'file:///etc/hosts', 'https://user:pass@example.com']) {
    await assert.rejects(validatePublicUrl(bad, publicLookup));
  }
  await assert.rejects(validatePublicUrl('https://rebind.example/secret', rebindLookup));
  // Public hostnames resolved via local TUN Fake-IP (198.18.0.0/15) are permitted while direct IP literals stay blocked.
  const fakeIpUrl = await validatePublicUrl('https://www.bing.com/search?q=test', async () => [{ address: '198.18.0.52', family: 4 }]);
  assert.equal(fakeIpUrl.hostname, 'www.bing.com');

  const runWeb = createWebTools({
    allowWindowsProxy: false,
    lookup: async host => host === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }],
    fetchImpl: async url => {
      assert.equal(url, 'https://public.example/hop');
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8839/private' } });
    }
  });
  const blocked = await runWeb('web_read', { url: 'https://public.example/hop' });
  assert.equal(blocked.receipt.status, 'error');
  assert.match(blocked.receipt.notice, /无法读取|拦截|禁止/);
});

test('parsers extract clean results from Bing RSS, DuckDuckGo HTML, Tavily and article HTML', async () => {
  const rss = `<?xml version="1.0"?><rss><channel><item><title>星光博物馆 &amp; 夜展</title><link>https://museum.example/night</link><description><![CDATA[今晚开放至 21:00。]]></description></item></channel></rss>`;
  assert.deepEqual(parseBingRss(rss, 5), [
    { title: '星光博物馆 & 夜展', url: 'https://museum.example/night', snippet: '今晚开放至 21:00。' }
  ]);

  const ddg = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnews.example%2Fstory">早安新闻</a><a class="result__snippet">今天晴转多云。</a></div>`;
  assert.deepEqual(parseDuckDuckGoHtml(ddg, 5), [
    { title: '早安新闻', url: 'https://news.example/story', snippet: '今天晴转多云。' }
  ]);

  const html = `<html><head><title>测试文章</title><style>.x{color:red}</style></head><body><nav>顶部菜单栏</nav><article><p>第一段正文，写得很认真，超过一百二十个字的干净内容用来验证正文提取器会优先选中文章主体区域。${'这是一句补充正文。'.repeat(12)}</p><script>alert(1)</script></article><footer>页脚信息</footer></body></html>`;
  const extracted = extractReadableText(html, 'text/html; charset=utf-8');
  assert.equal(extracted.title, '测试文章');
  assert.match(extracted.text, /第一段正文/);
  assert.ok(!extracted.text.includes('alert(1)'));
  assert.ok(!extracted.text.includes('顶部菜单栏'));
  assert.ok(!extracted.text.includes('页脚信息'));

  const runTavily = createWebTools({
    allowWindowsProxy: false,
    env: { HAVEN_TAVILY_API_KEY: 'fixture-tavily-key' },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, opts) => {
      assert.equal(url, 'https://api.tavily.com/search');
      assert.equal(JSON.parse(opts.body).query, '今夜天象');
      return Response.json({ results: [{ title: '木星冲日', url: 'https://sky.example/jupiter', content: '今晚适合观测。' }] });
    }
  });
  const searched = await runTavily('web_search', { query: '今夜天象', limit: 3 });
  assert.equal(searched.receipt.status, 'ok');
  assert.equal(searched.receipt.engine, 'Tavily');
  assert.equal(searched.receipt.results[0].url, 'https://sky.example/jupiter');
});

test('per-route web toggle exposes web_search and web_read, streams tool events and respects disabling', async t => {
  const events = [];
  let modelRound = 0;
  const model = 'fixture-5.6';
  const useWeb = createWebTools({
    allowWindowsProxy: false,
    env: {},
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async url => {
      if (url.startsWith('https://www.bing.com/search')) {
        return new Response('<rss><channel><item><title>周末展讯</title><link>https://art.example/show</link><description>本周末开展。</description></item></channel></rss>',
          { headers: { 'content-type': 'application/xml' } });
      }
      if (url === 'https://art.example/show') {
        return new Response('<html><head><title>周末展讯详情</title></head><body><main><p>水彩手账特展周六上午十点开幕。</p></main></body></html>',
          { headers: { 'content-type': 'text/html' } });
      }
      throw new Error('Unexpected URL: ' + url);
    }
  });

  const routes = createLiveRoutes({
    baseURL: 'https://fixture.example/v1',
    model,
    apiKey: 'test-only',
    useWeb,
    fetchImpl: async () => {
      modelRound++;
      const delta = modelRound === 1
        ? { tool_calls: [{ id: 'w-1', type: 'function', function: { name: 'web_search', arguments: '{"query":"周末展讯"}' } }] }
        : modelRound === 2
          ? { tool_calls: [{ id: 'w-2', type: 'function', function: { name: 'web_read', arguments: '{"url":"https://art.example/show"}' } }] }
          : { content: '查到了，水彩手账特展周六上午十点开幕！' };
      const finish = modelRound < 3 ? 'tool_calls' : 'stop';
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
    embedder: false
  });
  t.after(() => store.close());

  routes.select(store, { route: 'gemini', model });
  assert.equal((await routes.toolList(store)).groups.some(g => g.id === 'web'), false);

  const enabled = routes.setWeb(store, { route: 'gemini', enabled: true });
  assert.equal(enabled.routes.find(r => r.id === 'gemini').webEnabled, true);
  assert.equal((await routes.toolList(store)).groups.some(g => g.id === 'web'), true);

  const result = await store.send(
    { requestId: 'web-turn-1', text: '帮我查查周末展讯' },
    () => {},
    event => events.push(event)
  );
  const answer = result.messages.at(-1);
  assert.equal(answer.text, '查到了，水彩手账特展周六上午十点开幕！');
  assert.deepEqual(answer.meta.memoryTools.map(r => [r.name, r.status]), [['web_search', 'ok'], ['web_read', 'ok']]);
  assert.equal(answer.meta.memoryTools[1].title, '周末展讯详情');
  assert.ok(events.some(e => e.type === 'tool' && e.name === 'web_search' && e.phase === 'done' && e.meta === '找到 1 条'));
  assert.ok(events.some(e => e.type === 'tool' && e.name === 'web_read' && e.phase === 'done' && e.meta === 'art.example'));
});
