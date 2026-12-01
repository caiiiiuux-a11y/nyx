import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openHistoryIndex, syncExport, syncHaven } from './history-index.mjs';

test('indexes export messages with exact provenance and branch separation', () => {
  const source = new DatabaseSync(':memory:');
  source.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, body TEXT, epoch REAL, active_branch INTEGER, file TEXT, pointer TEXT);
    INSERT INTO messages VALUES(1,'c1','user','雨后山间的雾',100,1,'chat.json','p1');
    INSERT INTO messages VALUES(2,'c1','assistant','让蓝色茶杯显得安静',101,1,'chat.json','p2');
    INSERT INTO messages VALUES(3,'c1','assistant','平行分支内容',102,2,'chat.json','p3');`);
  const index = openHistoryIndex(':memory:');
  syncExport(index, source);
  const hits = index.search('蓝色茶杯');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].messages[1].text, '让蓝色茶杯显得安静');
  assert.equal(hits[0].messages[1].pointer, 'p2');
  assert.equal(index.search('平行分支内容').length, 1);
  index.close(); source.close();
});

test('syncs only completed Haven turns and isolates route', () => {
  const haven = new DatabaseSync(':memory:');
  haven.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY, thread TEXT, route TEXT, created TEXT, draft TEXT, answer TEXT);
    INSERT INTO turns VALUES(1,'t1','gemini','2026-01-01T00:00:00Z','{"text":"旧问题"}','{"text":"旧回答"}');
    INSERT INTO turns VALUES(2,'t1','mock','2026-01-01T00:01:00Z','{"text":"模拟问题"}','{"text":"模拟回答"}');
    INSERT INTO turns VALUES(3,'t1','gemini','2026-01-01T00:02:00Z','{"text":"未完成"}',NULL);`);
  const index = openHistoryIndex(':memory:');
  syncHaven(index, haven, { route:'gemini' });
  assert.equal(index.search('旧问题',{route:'gemini'}).length, 1);
  assert.equal(index.search('模拟问题').length, 0);
  assert.equal(index.search('未完成').length, 0);
  index.close(); haven.close();
});

test('regenerate with equal length is detected and keeps completed route isolated', () => {
  const haven = new DatabaseSync(':memory:');
  haven.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY, thread TEXT, route TEXT, created TEXT, draft TEXT, answer TEXT);
    INSERT INTO turns VALUES(1,'t1','gemini','2026-01-01T00:00:00Z','{"text":"问题"}','{"text":"旧答案"}');
    INSERT INTO turns VALUES(2,'t1','other','2026-01-01T00:01:00Z','{"text":"问题2"}','{"text":"路线答案"}');`);
  const index = openHistoryIndex(':memory:');
  syncHaven(index, haven, { route: 'gemini', space: 'model-a' });
  const row = index.db.prepare('SELECT rowid,space FROM chunks WHERE route=?').get('gemini');
  index.db.prepare('UPDATE chunks SET embedding=?,space=? WHERE rowid=?').run(Buffer.from(new Float32Array([1, 2]).buffer), 'model-a', row.rowid);
  haven.prepare('UPDATE turns SET answer=? WHERE id=1').run('{"text":"新答案"}');
  syncHaven(index, haven, { route: 'gemini', space: 'model-a' });
  assert.equal(index.search('新答案', { route:'gemini' }).length, 1);
  assert.equal(index.search('旧答案', { route:'gemini' }).length, 0);
  assert.equal(index.db.prepare('SELECT space,embedding FROM chunks WHERE route=?').get('gemini').space, 'model-a');
  assert.equal(index.search('路线答案', { route:'gemini' }).length, 0);
  haven.prepare('DELETE FROM turns WHERE id=1').run();
  syncHaven(index, haven, { route: 'gemini', space: 'model-a' });
  assert.equal(index.search('新答案', { route:'gemini' }).length, 0);
  index.close(); haven.close();
});

test('long emoji text is searchable without broken surrogate halves', () => {
  const source = new DatabaseSync(':memory:');
  source.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, body TEXT, epoch REAL, active_branch INTEGER);');
  const text = '😀'.repeat(1900);
  source.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(1, 'emoji', 'user', text, 0, 1);
  const index = openHistoryIndex(':memory:');
  syncExport(index, source);
  const rows = index.db.prepare('SELECT messages FROM chunks').all();
  assert.ok(rows.length > 1);
  for (const row of rows) assert.doesNotMatch(JSON.parse(row.messages)[0].text, /\uD800|\uDC00/);
  index.close(); source.close();
});
