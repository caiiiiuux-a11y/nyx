import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openWake } from './wake.mjs';

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE chat_windows (id TEXT PRIMARY KEY, route TEXT, model TEXT, context_budget INTEGER, cache_mode TEXT);
    INSERT INTO chat_windows VALUES ('a','local','first',8192,'auto'), ('b','local','first',8192,'auto');
    CREATE TABLE turns (id INTEGER PRIMARY KEY, thread TEXT, route TEXT, draft TEXT, answer TEXT, created TEXT,
      stopped INTEGER DEFAULT 0, budget_blocked INTEGER DEFAULT 0);
    CREATE TABLE writes (id INTEGER PRIMARY KEY, action TEXT);
  `);
  let time = Date.parse('2026-12-01T03:00:00Z');
  let decision = { action: 'quiet', usage: { calls: 1 } };
  let calls = 0;
  const now = () => time;
  const runOptions = {
    db, now,
    decide: args => { calls++; return typeof decision === 'function' ? decision(args) : decision; },
    publish: ({ runId, action }) => {
      db.prepare('INSERT INTO writes VALUES (?,?)').run(runId, action);
      return { id: runId, date: '2026-12-01' };
    },
    ...options
  };
  return {
    db, now, wake: openWake(runOptions), reopen: () => openWake(runOptions),
    calls: () => calls, set: value => { decision = value; },
    addHours: n => { time += n * 3_600_000; },
    insertTurn(draft = {}, answer = { text: 'private' }, route = 'local') {
      return db.prepare('INSERT INTO turns (thread,route,draft,answer,created) VALUES (?,?,?,?,?)')
        .run('a', route, JSON.stringify(draft), answer == null ? null : JSON.stringify(answer), new Date(time).toISOString()).lastInsertRowid;
    },
    writes: () => db.prepare('SELECT COUNT(*) AS count FROM writes').get().count
  };
}

test('automatic schedule is opt-in, follows self timing, and passes missed wakes on restart', async t => {
  const f = fixture(t);
  assert.equal(f.wake.status('a').nextWakeAt, null);
  assert.equal(f.wake.configure('a', { enabled: true }).nextWakeAt, '2026-12-01T07:00:00.000Z');
  f.addHours(4);
  f.set({ action: 'quiet', nextWakeAt: '2026-12-01T10:00:00Z' });
  await f.wake.tick();
  assert.equal(f.wake.status('a').nextWakeSource, 'self');
  assert.equal(f.wake.status('a').nextWakeAt, '2026-12-01T10:00:00.000Z');
  f.addHours(3);
  const restarted = f.reopen();
  await restarted.tick();
  assert.equal(f.calls(), 1);
  assert.equal(restarted.status('a').nextWakeAt, '2026-12-01T14:00:00.000Z');
});

test('a manual-only self proposal stays visible without being scheduled', async t => {
  const f = fixture(t, { allowSchedule: false });
  f.set({ action: 'quiet', nextWakeAt: '2026-12-01T04:00:00Z' });
  await f.wake.run('a');
  assert.equal(f.wake.status('a').nextWakeSource, 'self');
  assert.equal(f.wake.configure('a', { quietEnd: '07:15' }).nextWakeAt, '2026-12-01T04:00:00.000Z');
  f.addHours(1);
  await f.wake.tick();
  assert.equal(f.calls(), 1);
});

test('a waiting schedule only resumes after a real same-route human turn', async t => {
  const f = fixture(t);
  f.insertTurn();
  f.wake.configure('a', { enabled: true });
  f.set({ action: 'quiet', waitForUser: true });
  await f.wake.run('a');
  assert.equal(f.wake.status('a').waitForUser, true);
  f.insertTurn({ wake: true });
  f.insertTurn({}, { text: 'a different route' }, 'remote');
  await f.wake.tick();
  assert.equal(f.wake.status('a').nextWakeAt, null);
  f.insertTurn();
  await f.wake.tick();
  assert.equal(f.wake.status('a').waitForUser, false);
  assert.equal(f.wake.status('a').nextWakeAt, '2026-12-01T07:00:00.000Z');
});

test('an advanced lab alarm uses the saved memo, fires once and leaves recurring scheduling off', async t => {
  const f = fixture(t, { allowSchedule: false });
  const original = f.wake.scheduleSelf('a', { minutes: 30, note: 'synthetic memo' });
  const { fire } = f.wake.armSelfAlarmOnce('a', original.nextWakeAt, true);
  assert.equal(Date.parse(f.wake.status('a').nextWakeAt), f.now() + 5 * 60000);
  assert.equal(f.wake.status('a').oneShotArmed, true);
  await fire();
  assert.equal(f.calls(), 0);
  f.set(({ context, manual }) => {
    assert.equal(manual, false);
    assert.equal(context.alarmNote, 'synthetic memo');
    return { action: 'note', text: 'synthetic', nextWakeAt: '2026-12-01T06:00:00Z' };
  });
  f.addHours(5/60);
  await Promise.all([fire(), fire(), f.wake.tick()]);
  f.addHours(3);
  await f.wake.tick();
  assert.equal(f.calls(), 1);
  assert.equal(f.writes(), 1);
  assert.equal(f.wake.status('a').history[0].trigger, 'scheduled');
  assert.equal(f.wake.status('a').scheduleAllowed, false);
  assert.equal(f.wake.status('a').oneShotArmed, undefined);
});

test('a cancelled, replaced, missed or rerouted lab alarm cannot fire', async t => {
  for (const change of ['cancel', 'replace', 'miss', 'route']) {
    const f = fixture(t, { allowSchedule: false });
    const alarm = f.wake.scheduleSelf('a', { minutes: 10 });
    const { fire } = f.wake.armSelfAlarmOnce('a', alarm.nextWakeAt);
    if (change === 'cancel') f.wake.scheduleSelf('a', { cancel: true });
    if (change === 'replace') f.wake.scheduleSelf('a', { minutes: 10, note: 'replacement' });
    if (change === 'route') f.db.exec("UPDATE chat_windows SET route='other' WHERE id='a'");
    f.addHours(change === 'miss' ? 1 : 10/60);
    await assert.rejects(fire(), { status: 409 });
    assert.equal(f.calls(), 0);
  }
});

test('quiet hours and an unanswered proactive message suppress only direct messages', async t => {
  const f = fixture(t);
  f.set({ action: 'message', text: 'Hello' });
  f.insertTurn();
  assert.equal((await f.wake.run('a')).run.status, 'completed');
  f.insertTurn({ wake: true });
  assert.equal((await f.wake.run('a')).run.status, 'skipped');
  f.addHours(14);
  f.insertTurn();
  assert.equal((await f.wake.run('a')).run.reason, '现在是静音时间');
  f.set({ action: 'note', text: 'A short note' });
  assert.equal((await f.wake.run('a')).run.action, 'note');
  assert.equal(f.writes(), 2);
});

test('a competing foreground turn or model switch supersedes an in-flight result', async t => {
  const f = fixture(t);
  let resolve;
  f.set(() => new Promise(done => { resolve = done; }));
  let pending = f.wake.run('a');
  await assert.rejects(f.wake.run('b'), { status: 409 });
  f.insertTurn();
  resolve({ action: 'note', text: 'Old context' });
  assert.equal((await pending).run.status, 'skipped');
  pending = f.wake.run('a');
  f.db.exec("UPDATE chat_windows SET model='other' WHERE id='a'");
  resolve({ action: 'note', text: 'Old model' });
  assert.equal((await pending).run.status, 'skipped');
  assert.equal(f.writes(), 0);
});

test('room-wide daily cap, failure pause and manual recovery persist', async t => {
  const f = fixture(t);
  f.set(() => { throw new Error('private upstream details'); });
  for (let i = 0; i < 3; i++) assert.equal((await f.wake.run('a')).run.status, 'failed');
  assert.equal(f.wake.status('a').paused, true);
  assert.doesNotMatch(JSON.stringify(f.wake.status('a')), /private upstream details/);
  await assert.rejects(f.wake.run('a'), { status: 409 });
  f.wake.configure('a', { resume: true });
  f.set({ action: 'quiet' });
  await f.wake.run('b');
  await assert.rejects(f.wake.run('a'), { status: 409 });
  f.addHours(14);
  assert.equal((await f.reopen().run('a')).run.status, 'completed');
});

test('publishing rolls back, stale pending rows do not block, and scheduling can be unavailable', async t => {
  let db;
  const f = fixture(t, { allowSchedule: false, publish({ runId, action }) {
    db.prepare('INSERT INTO writes VALUES (?,?)').run(runId, action);
    throw new Error('failed after write');
  } });
  ({ db } = f);
  assert.equal(f.wake.status('a').scheduleAllowed, false);
  assert.throws(() => f.wake.configure('a', { enabled: true }), { status: 409 });
  assert.equal(f.wake.configure('a', { quietStart: '12:12' }).settings.quietStart, '12:12');
  f.insertTurn({}, null);
  await assert.rejects(f.wake.run('a'), { status: 409 });
  f.addHours(1);
  f.set({ action: 'note', text: 'Atomic', usage: { calls: 1 }, source: {
    route: 'ignored', topicId: 24, pocketIds: ['card-5', 'invalid value', 'card-6', 'card-7'], private: 'excluded'
  } });
  const { run } = await f.wake.run('a');
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.usage, { calls: 1 });
  assert.deepEqual(run.source, { route: 'local', model: 'first', topicId: 24, pocketIds: ['card-5', 'card-6'] });
  assert.equal(f.writes(), 0);
});

test('a decision exceeding the per-run call budget cannot publish', async t => {
  const f = fixture(t);
  f.set({ action: 'note', text: 'Over budget', usage: { calls: 2 } });
  assert.equal((await f.wake.run('a')).run.status, 'failed');
  assert.equal(f.writes(), 0);
});

test('foreground recap is limited to earlier same-route note and diary excerpts', async t => {
  const f = fixture(t);
  f.insertTurn({ text: 'private human' });
  f.addHours(1);
  f.set({ action: 'note', text: '之前的便签' });
  await f.wake.run('a');
  f.addHours(1);
  const beforeTurnId = f.insertTurn();
  f.addHours(1);
  f.set({ action: 'diary', text: '未来的日记' });
  await f.wake.run('a');
  assert.deepEqual(f.wake.context('a').recentActions, [
    { action: 'diary', at: '2026-12-01T06:00:00.000Z', date: '2026-12-01' }
  ]);
  f.db.exec("UPDATE chat_windows SET route='new' WHERE id='a'");
  assert.equal(f.wake.status('a').history.length, 0);
  assert.deepEqual(f.wake.context('a').recentActions, []);
  const recap = f.wake.context('a', { beforeTurnId });
  assert.deepEqual(recap.recentActions, [
    { action: 'note', at: '2026-12-01T04:00:00.000Z', excerpt: '之前的便签', date: '2026-12-01' }
  ]);
  assert.doesNotMatch(JSON.stringify(recap), /private/);
});

test('chat alarm tool schedules with memo, delivers alarmNote, respects self-only mode and cancels cleanly', async t => {
  let seenCard;
  const f = fixture(t);
  f.set(({ context }) => { seenCard = context; return { action: 'quiet', usage: { calls: 1 } }; });
  f.wake.configure('a', { enabled: true, autoInterval: false, quietStart: '00:00', quietEnd: '00:00' });
  assert.equal(f.wake.status('a').nextWakeAt, null);
  assert.equal(f.wake.status('a').settings.autoInterval, false);
  await f.wake.tick();
  assert.equal(f.calls(), 0);
  assert.equal(f.wake.scheduleSelf('a', { minutes: 2 }).status, 'error');
  const booked = f.wake.scheduleSelf('a', { minutes: 60, note: '问金金考完试顺不顺利' });
  assert.equal(booked.status, 'ok');
  assert.equal(f.wake.status('a').nextWakeNote, '问金金考完试顺不顺利');
  assert.equal(f.wake.status('a').nextWakeSource, 'self');
  f.addHours(1);
  await f.wake.tick();
  assert.equal(f.calls(), 1);
  assert.equal(seenCard.alarmNote, '问金金考完试顺不顺利');
  assert.equal(seenCard.quietHours, false);
  assert.equal(f.wake.status('a').nextWakeAt, null);
  f.wake.scheduleSelf('a', { minutes: 30, note: '稍后再来' });
  assert.equal(f.wake.scheduleSelf('a', { cancel: true }).action, 'cancelled');
  assert.equal(f.wake.status('a').nextWakeAt, null);
  assert.equal(f.wake.status('a').nextWakeNote, null);
});
