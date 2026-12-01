import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openVerbatimSearch } from './verbatim-search.mjs';

test('export search returns exact excerpts and source pointers for visible branches', t => {
  const dir = mkdtempSync(join(tmpdir(), 'haven-verbatim-'));
  const path = join(dir, 'quotes.sqlite');
  const writer = new DatabaseSync(path);
  writer.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY, role, body, active_branch, epoch);
    CREATE TABLE sources(file, pointer, message);
    CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram');
    INSERT INTO messages VALUES(1,'user','旧信写着：铃兰与星辰。',1,1),
      (2,'assistant','铃兰放在旧分支。',0,2);
    INSERT INTO sources VALUES('notes.json','/messages/0/say',1);
    INSERT INTO search(rowid,body) SELECT id,body FROM messages`);
  writer.close();
  const search = openVerbatimSearch(path);
  t.after(() => { search.close(); rmSync(dir, {recursive:true}); });
  for (const phrase of ['铃兰', '铃兰与星辰']) {
    const match = search(phrase);
    assert.equal(match.excerpt, '旧信写着：铃兰与星辰。');
    assert.equal(match.pointer, '/messages/0/say');
    assert.equal(match.file, 'notes.json');
  }
  assert.equal(search('旧分支'), undefined);
  assert.equal(search('OR "旧分支"'), undefined);
  assert.throws(() => search(' '));
});
