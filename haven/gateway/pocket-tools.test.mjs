import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPocketStore } from './pocket.mjs';
import { usePocket } from './pocket-tools.mjs';
import { RequestError } from './store.mjs';

test('pocket tools preserve attribution, retry once, and page without marking as discussed', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const pocket = createPocketStore(db,RequestError);
  const human = {id:1,ts:'2026-12-01T06:00:00Z',text:'等读完再聊结尾',meta:{thread:'test'}};
  const save = (text,quote) => usePocket(pocket,'pocket_save',{text,quote},human);
  const read = args => usePocket(pocket,'pocket_read',args,human).evidence;
  assert.equal(save('聊结尾','凭空写的').receipt.status,'error');
  const {id} = save('这本书最后选了谁？','读完再聊').evidence;
  assert.equal(save('重复请求').evidence.created,false);
  assert.equal(read({id}).originalQuote,'读完再聊');
  assert.equal(pocket.read(id).note.author,'Adrian');
  for (human.id=2;human.id<=5;human.id++) save('纸条'+human.id);
  const first = read({});
  assert.equal(first.notes.length,3);
  assert.equal(read({before:first.before}).notes.length,2);
  assert.equal(pocket.read(id).note.discussed,false);
  pocket.setDiscussed(id,{discussed:true});
  assert.equal(read({before:first.before}).notes.length,1);
  assert.equal(read({id:'missing'}).found,false);
  const old = { id:'79dfcce7-c337-4000-8765-123456789abc', text:'以前手写的纸条', author:'Iris',
    createdAt:human.ts, attachmentNames:[], discussed:true, importHandwritten:true };
  assert.equal(pocket.create(old).note.discussed,true);
  pocket.setDiscussed(old.id,{discussed:false});
  assert.equal(pocket.create(old).note.discussed,false);
});
