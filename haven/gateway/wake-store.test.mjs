import assert from 'node:assert/strict';
import test from 'node:test';
import { openStore } from './store.mjs';

const model = 'iris-demo-a';
const route = 'fixture-route';
const thread = 'window';

function fixture(t, decisions) {
  const foreground = [];
  const wakes = [];
  const store = openStore(':memory:', {
    provider: 'live-lab', models: [model], modelsForRoute: () => [model], enableCalendar: true,
    embedder: false, archiveRecall: false, resumePendingOnRead: false,
    complete(request) {
      foreground.push(request);
      return { text: '收到上一句。', provider: request.route };
    },
    wakeOptions: { allowSchedule: false, calendarAllowed: () => true, pocketAllowed: () => true,
      decideWake(request) {
        wakes.push(request);
        assert.ok(decisions.length, 'unexpected wake decision request');
        return decisions.shift();
      } }
  });
  t.after(() => store.close());
  store.selectModel({ thread, model, route });
  store.wake.configure(thread, { quietStart: '00:00', quietEnd: '00:00' });
  return { store, foreground, wakes };
}

test('a wake message appears as a standalone Adrian turn and in the next foreground request only', async t => {
  const text = '窗边给你留了一盏灯。';
  const { store, foreground, wakes } = fixture(t, [{ action: 'message', text }]);
  const prior = await store.send({ thread, text: '我先去忙。', requestId: 'wake-fixture-first' });
  const { run } = await store.wake.run(thread, { manual: true });
  assert.equal(run.status, 'completed');
  const { messages } = await store.history({ thread });
  assert.deepEqual(messages.map(({ from, text }) => [from, text]), [
    ['human', '我先去忙。'], ['ai', '收到上一句。'], ['ai', text]
  ]);
  const wake = messages.at(-1);
  assert.equal(wake.meta.wake, true);
  assert.equal(wake.meta.route, route);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0].card.latestTopic, { id: prior.messages.at(-1).id, iris: '我先去忙。', adrian: '收到上一句。' });
  const incremental = await store.history({ thread, since: prior.messages.at(-1).id });
  assert.deepEqual(incremental.messages.map(message => message.id), [wake.id]);

  await store.send({ thread, text: '我回来了。', requestId: 'wake-fixture-followup' });
  assert.deepEqual(foreground.at(-1).messages.slice(-3), [
    { role: 'user', content: '[小屋记录：阿川醒来后主动留言，Iris 当时没有发言。]' },
    { role: 'assistant', content: text },
    { role: 'user', content: '我回来了。' }
  ]);
  await store.regenerate({ id: prior.messages.at(-1).id, thread, requestId: 'wake-fixture-regenerate' });
  assert.ok(!foreground.at(-1).messages.some(message => message.content.includes(text)));
});

test('a wake note is visible on the selected calendar route and its recap respects the foreground turn cutoff', async t => {
  const text = '给 Iris 留一张小纸条。';
  const { store, foreground } = fixture(t, [{ action: 'note', text }]);
  const previous = await store.send({ thread, text: '早。', requestId: 'wake-note-previous' });
  const { run } = await store.wake.run(thread, { manual: true });
  assert.equal(run.status, 'completed');
  const date = run.result.date;
  const notes = store.calendar.notes(date, route);
  assert.deepEqual(notes.map(note => note.text), [text]);
  assert.deepEqual(store.calendar.notes(date, 'other-route'), []);
  assert.deepEqual((await store.history({ thread })).messages, previous.messages);
  await store.send({ thread, text: '晚安。', requestId: 'wake-note-next' });
  const recap = foreground.at(-1).messages.at(-1).content;
  assert.match(recap, /小屋行动记录/);
  assert.ok(recap.includes(date));
  await store.regenerate({ id: previous.messages.at(-1).id, thread, requestId: 'wake-note-regenerate' });
  assert.doesNotMatch(foreground.at(-1).messages.at(-1).content, /小屋行动记录/);
});

test('a wake diary entry adds one calendar star without creating a chat reply', async t => {
  const text = '我想记住这片晚霞。';
  const { store } = fixture(t, [{ action: 'diary', text }]);
  const { run } = await store.wake.run(thread, { manual: true });
  assert.equal(run.status, 'completed');
  assert.deepEqual(store.calendar.stars(run.result.date, route).map(star => star.text), [text]);
  assert.deepEqual(store.calendar.stars(run.result.date, 'other-route'), []);
  assert.deepEqual((await store.history({ thread })).messages, []);
});
