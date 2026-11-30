import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveRoutes } from './live-routes.mjs';
import { openStore } from './store.mjs';
import { previewSystemMessage } from './system-message.mjs';

test('a manually added provider uses only its enabled tools, including in its bound books', async t => {
  const model = 'gpt-5.6-fixture', date = '2026-11-30';
  const wire = [];
  let toolsRead = 0, memoryCalls = 0, store;
  const routes = createLiveRoutes({
    personalMemory: { listTools() {
      toolsRead++;
      return [{ name: 'pulse', parameters: { type: 'object', properties: {} } }];
    }, surface: () => null, callTool() { memoryCalls++; return { text: 'fixture' }; } },
    readCalendar: (args, day, id) => store.calendar.read(args, day, id),
    fetchImpl: async (_, options) => {
      if (!options.body) return Response.json({ data: [{ id: model }] });
      const req = JSON.parse(options.body);
      wire.push(req);
      let delta = { content: 'ok' }, finish_reason = 'stop';
      const last = req.messages.at(-1);
      if (last.content === 'write') {
        delta = { tool_calls: [
          { index: 0, id: 'call_A', type: 'function', function: { name: 'pulse', arguments: '{}' } },
          { index: 1, id: 'call_B', type: 'function', function: { name: 'calendar_note', arguments: JSON.stringify({ date, text: 'fixture' }) } }
        ] };
        finish_reason = 'tool_calls';
      }
      if (last.content === 'diary' || req.tool_choice?.function?.name === 'calendar_reply') {
        delta = { tool_calls: [{ index: 0, id: 'call_C', type: 'function', function: { name: 'calendar_reply',
          arguments: JSON.stringify({ date, text: 'day fixture' }) } }] };
        finish_reason = 'tool_calls';
      }
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  store = openStore(':memory:', { models: ['iris-demo-a'], modelsForRoute: id => routes.active(id).models,
    complete: routes.complete, enableCalendar: true, embedder: false });
  t.after(() => store.close());
  const add = label => routes.add(store, { label, baseURL: 'https://' + label + '.example/v1' });
  const { addedRoute: route } = await add('alpha');
  const { addedRoute: other } = await add('beta');
  routes.select(store, { route, model });
  assert.deepEqual((await routes.toolList(store)).groups, []);
  assert.equal(routes.calendarTarget(store).ready, false);
  assert.throws(() => routes.setCalendar(store, { route: 'mock', enabled: true }));
  routes.setCalendar(store, { route, enabled: true });
  assert.deepEqual((await routes.toolList(store)).groups.map(g => g.id), ['calendar']);
  assert.equal(toolsRead, 0);
  routes.setMemorySource(store, { route, source: 'personal' });
  assert.equal(routes.active(other).calendarEnabled, false);
  assert.equal(routes.memoryScope(other, model), null);
  store.persona.append({ expectedVersion: 1, instructions: 'fixture 🌷' });
  const versions = store.persona.versions();
  assert.deepEqual(versions.map(v => [v.version, v.characterCount, v.instructions]),
    [[2, 9, 'fixture 🌷'], [1, 0, '']]);
  assert.ok(versions.every(v => v.createdAt));
  const preview = () => previewSystemMessage(store.persona.read(), routes.previewSections(store, 'window'));
  const { stablePrefix, dynamicSuffix } = preview();
  assert.equal(wire.length, 0);
  assert.equal(toolsRead, 0);
  const chat = await store.send({ requestId: 'both', text: 'write' });
  assert.equal(chat.messages[1].text, 'ok');
  assert.equal(memoryCalls, 1);
  assert.equal(wire[0].messages[0].content, stablePrefix + dynamicSuffix);
  assert.deepEqual(wire[1].messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['call_A','call_B']);
  const target = routes.calendarTarget(store);
  assert.deepEqual(target, { route, model, ready: true });
  const diary = store.calendar.openDay(date, target);
  await store.send({ thread: diary, requestId: 'day', text: 'diary' });
  assert.ok(wire.some(r => r.tools?.some(tool => tool.function.parameters.properties.date?.enum?.includes(date))));
  const book = store.calendar.openStorybook(target);
  await store.send({ thread: book, requestId: 'story', text: 'story' });
  assert.equal(wire.at(-1).tools, undefined);
  assert.match(wire.at(-1).messages[0].content, /故事本/);
  routes.setCalendar(store, { route, enabled: false });
  assert.deepEqual((await routes.toolList(store)).groups.map(g => g.id), ['ombre']);
  const count = wire.length;
  await assert.rejects(store.send({ thread: book, requestId: 'closed', text: 'story again' }), { status: 409 });
  assert.equal(wire.length, count);
});
