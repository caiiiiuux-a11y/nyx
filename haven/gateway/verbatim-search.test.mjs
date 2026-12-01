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

test('history combines lexical and indexed vectors, enforces route, dates and current context', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT PRIMARY KEY,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,local_date TEXT,timezone TEXT,message_range TEXT,speakers TEXT,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const insert = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const add = (id, source, conversation, text, epoch, vector, route = null) => {
    const msg = JSON.stringify([{id,text,role:'user',epoch,file:'fixture.json',pointer:'/0'}]);
    const bytes = Buffer.alloc(vector.length*4); vector.forEach((x,i) => bytes.writeFloatLE(x,i*4));
    insert.run(id,source,conversation,epoch,epoch,'','','','',text,msg,bytes,'fixture',route);
    db.prepare('INSERT INTO chunk_fts(rowid,raw_text) SELECT rowid,raw_text FROM chunks WHERE chunk_id=?').run(id);
  };
  const epoch = Date.parse('2025-01-01T16:30:00Z')/1000;
  add('a','export','old','小明喜欢星星。',epoch,[0,1]);
  add('b','export','old2','小明最爱蓝色的花。',epoch,[1,0]);
  add('c','haven','current','小明当前消息。',epoch,[1,0],'route-a');
  add('d','haven','private','小明其他线路。',epoch,[1,0],'route-b');
  const search = createHistorySearch(db,{embedder:{identity:'fixture',async embed(){return [[1,0]];}}});
  const result = await search({query:'小明喜欢什么花',keywords:['小明'],date_from:'2025-01-02',date_to:'2025-01-02'}, {timezone:'Asia/Singapore',route:'route-a',thread:'current',excludeIds:['c']});
  assert.equal(result.mode,'hybrid');
  assert.equal(result.hits[0].messages[0].id,'b');
  assert.equal(result.hits[0].start_time,'2025-01-02 00:30:00');
  assert.equal(result.hits[0].messages[0].pointer,'/0');
  assert.deepEqual(result.hits.map(x => x.messages[0].id).sort(),['a','b']);
  assert.deepEqual((await search({query:'小明',date_to:'2025-01-01'},{route:'route-a'})).hits,[]);
  await assert.rejects(search({query:'小明',date_from:'2025-02-30'}));
});

test('history falls back on lexical candidates when embedding fails and bounds output', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT PRIMARY KEY,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const text = '小明' + '很长的内容'.repeat(200);
  db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('a','export','old',1,1,text,JSON.stringify([{id:'1',text,role:'user',epoch:1}]),null,null,null,null);
  db.prepare('INSERT INTO chunk_fts(rowid,raw_text) SELECT rowid,raw_text FROM chunks').run();
  const search = createHistorySearch(db,{embedder:{async embed(){throw Error('offline');}}});
  const result = await search({query:'小明'});
  assert.equal(result.mode,'lexical');
  assert.match(result.notice,/不可用/);
  const slow = createHistorySearch(db,{embedder:{async embed(){throw new DOMException('fixture','TimeoutError');}}});
  const timedOut = await slow({query:'小明'});
  assert.match(timedOut.notice,/超时/);
  assert.deepEqual(timedOut.hits,result.hits);
  assert.ok([...result.hits[0].messages[0].text].length <= 1800);
});

test('time-only returns recent multi-speaker chunks from both sources without embedding', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT PRIMARY KEY,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const insert = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const time = text => Date.parse(text)/1000;
  const old = time('2025-01-02T01:00:00Z'), newer = time('2025-01-02T02:00:00Z');
  insert.run('old','export','export-thread',old,old,'旧话',JSON.stringify([{id:'1',role:'user',text:'旧话',epoch:old,file:'source.json',pointer:'/first'}]),null,null,null,'');
  insert.run('new','haven','thread',newer,newer+5,'早安你好',JSON.stringify([{id:'2',role:'user',text:'早安',epoch:newer},{id:'3',role:'assistant',text:'你好',epoch:newer+5}]),null,null,'a','');
  let calls = 0;
  const search = createHistorySearch(db,{embedder:{async embed(){calls++; throw Error('should not run');}}});
  const result = await search({start_time:'2025-01-02T08:00:00+08:00',end_time:'2025-01-02T12:00:00+08:00',limit:8},{route:'a',timezone:'Asia/Singapore'});
  assert.equal(calls,0); assert.equal(result.mode,'time');
  assert.deepEqual(result.hits.map(x => x.chunk_id),['new','old']);
  assert.deepEqual(result.hits[0].messages.map(x => x.role),['user','assistant']);
  assert.equal(result.hits[0].start_time,'2025-01-02 10:00:00');
  assert.equal(result.hits[1].messages[0].pointer,'/first');
  const excluded = await search({start_time:'2025-01-02',limit:1},{route:'a',thread:'thread',excludeIds:['2']});
  assert.deepEqual(excluded.hits[0].messages.map(x => x.id),['3']);
  await assert.rejects(search({start_time:'2025-01-02',limit:9}));
  assert.ok((await search({start_time:'2025-01-02T09:00:00'},{route:'a',timezone:'Asia/Singapore'})).hits.length);
});

test('long matches keep later text, distribute budgets and retain distinct slices with the same id', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT, source TEXT, conversation_id TEXT, start_epoch REAL, end_epoch REAL, raw_text TEXT, messages TEXT, embedding BLOB, space TEXT, route TEXT, message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (let i=0;i<35;i++) {
    const text = i===34 ? '前'.repeat(1500)+'小明蓝色暗号'+'后'.repeat(300) : `小明第${i}条`;
    const msg = [{id:'same',role:'user',epoch:100+i,text,file:'a',pointer:`/${i}`}];
    add.run(String(i),'export','same-thread',100+i,100+i,text,JSON.stringify(msg),null,null,null,'');
    db.prepare('INSERT INTO chunk_fts(rowid,raw_text) SELECT rowid,raw_text FROM chunks WHERE chunk_id=?').run(String(i));
  }
  const search = createHistorySearch(db,{embedder:false});
  const out = await search({query:'小明蓝色暗号',keywords:['小明'],limit:3},{thread:'same-thread',excludeIds:['same']});
  assert.equal(out.hits.length,3);
  assert.equal(out.hits[0].chunk_id,'34');
  assert.match(out.hits[0].messages[0].text,/小明蓝色暗号/);
  assert.ok(out.hits.flatMap(h => h.messages).reduce((n,m) => n+[...m.text].length,0) <= 3600);
  assert.ok((await search({query:'明'})).hits.length);
});

test('date-only end excludes the next midnight and time-only preserves up to 1800 characters', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const midnight = Date.parse('2025-01-02T16:00:00Z')/1000;
  for (const [id,epoch] of [['in',midnight-1],['out',midnight]]) {
    const text = '长'.repeat(1500);
    add.run(id,'export','thread',epoch,epoch,text,JSON.stringify([{id,role:'user',text,epoch}]),null,null,null,'');
  }
  const search = createHistorySearch(db,{embedder:false});
  const result = await search({start_time:'2025-01-02',end_time:'2025-01-02'},{timezone:'Asia/Singapore'});
  assert.deepEqual(result.hits.map(h => h.chunk_id),['in']);
  assert.equal(result.hits[0].messages[0].text.length,1500);
});

test('synthetic named birthday evidence ranks ahead of repeated questions and keeps adjacent attribution', async t => {
  const { createHistorySearch, verbatimTool } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const chunks = [
    ['question', 500, ['洛青的生日是什么时候？']],
    ['answer', 100, ['洛青的生日是什么时候？','洛青的生日是 4 月 17 日。']],
    ['irrelevant', 900, ['洛青喜欢蓝色，今天是 4 月 17 日。']]
  ];
  for (const [id,epoch,texts] of chunks) {
    const messages = texts.map((text,i) => ({id:id+i,role:i ? 'assistant' : 'user',text,epoch:epoch+i,file:'fixture.json',pointer:`/${id}/${i}`}));
    const raw = texts.join('\n');
    add.run(id,'export',id,epoch,epoch+texts.length-1,raw,JSON.stringify(messages),null,null,null,'');
    db.prepare('INSERT INTO chunk_fts(rowid,raw_text) SELECT rowid,raw_text FROM chunks WHERE chunk_id=?').run(id);
  }
  const search = createHistorySearch(db,{embedder:false});
  const result = await search({query:'洛青的生日是什么时候？',keywords:['洛青','生日'],start_time:'',end_time:'',limit:''});
  assert.equal(result.hits[0].chunk_id,'answer');
  assert.deepEqual(result.hits[0].messages.map(m => m.role),['user','assistant']);
  assert.equal(result.hits[0].messages[1].pointer,'/answer/1');
  assert.match(verbatimTool.description,/没有限定/);
  assert.match(verbatimTool.description,/停止查找/);
});

test('empty optional arguments and local date-times preserve explicit time boundaries', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (const [id,time] of [['before','2025-02-04T00:59:59Z'],['inside','2025-02-04T01:00:00Z'],['after','2025-02-04T02:00:01Z']]) {
    const epoch = Date.parse(time)/1000;
    add.run(id,'export','t',epoch,epoch,'标记',JSON.stringify([{id,role:'user',text:'标记',epoch}]),null,null,null,'');
  }
  const search = createHistorySearch(db,{embedder:false});
  const result = await search({query:'',start_time:'2025-02-04T09:00',end_time:'2025-02-04 10:00:00',limit:''},{timezone:'Asia/Singapore'});
  assert.deepEqual(result.hits.map(h => h.chunk_id),['inside']);
  await assert.rejects(search({query:'标记',start_time:'2025-02-30T09:00'}));
  await assert.rejects(search({query:'标记',start_time:'not a date'}));
  await assert.rejects(search({query:'标记',start_time:'2025-03-09T02:30'},{timezone:'America/New_York'}));
});

test('active branch wins a close match and returned match offset counts code points', async t => {
  const { createHistorySearch } = await import('./verbatim-search.mjs');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE chunks(chunk_id TEXT,source TEXT,conversation_id TEXT,start_epoch REAL,end_epoch REAL,raw_text TEXT,messages TEXT,embedding BLOB,space TEXT,route TEXT,message_range TEXT);
    CREATE VIRTUAL TABLE chunk_fts USING fts5(raw_text, tokenize='trigram');`);
  const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (const [id,branch] of [['alternate','off:1'],['active','on']]) {
    const text = '🌟蓝色暗号';
    add.run(id,'export',id,100,100,text,JSON.stringify([{id,role:'user',text,epoch:100,branch}]),null,null,null,'');
    db.prepare('INSERT INTO chunk_fts(rowid,raw_text) SELECT rowid,raw_text FROM chunks WHERE chunk_id=?').run(id);
  }
  const result = await createHistorySearch(db,{embedder:false})({query:'蓝色暗号'});
  assert.deepEqual(result.hits.map(hit => hit.chunk_id),['active','alternate']);
  assert.equal(result.hits[0].messages[0].match_offset,1);
  assert.equal(result.hits[1].alternate,true);
});
