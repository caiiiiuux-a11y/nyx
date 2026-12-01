import test from 'node:test';
import assert from 'node:assert/strict';
import { openHistoryIndex } from './history-index.mjs';
import { fillHistoryVectors } from './history-vectors.mjs';

test('vector batches resume after rollback and re-embed on model change', async t => {
  const index = openHistoryIndex(':memory:');
  t.after(()=>index.close());
  for (const id of ['a','b','c']) index.db.prepare(
    "INSERT INTO chunks(chunk_id,source,conversation_id,raw_text,messages) VALUES(?,'export','sample',?,'[]')"
  ).run(id,id);
  const embedder = {identity:'A',embed: async texts => texts.map(()=>[3,4])};
  const fill = options => fillHistoryVectors(index.db,embedder,options);
  assert.equal((await fill({batchSize:1,maxBatches:1})).ready,1);
  embedder.embed = async () => [[1,0],[NaN]];
  await assert.rejects(fill({batchSize:2}));
  assert.equal(index.db.prepare('SELECT count(embedding) n FROM chunks').get().n,1);
  embedder.embed = async texts => texts.map(()=>[0,1]);
  assert.equal((await fill({})).completed,2);
  assert.equal((await fill({})).completed,0);
  embedder.identity = 'B';
  assert.equal((await fill({})).completed,3);
  assert.equal(index.db.prepare("SELECT count(*) n FROM chunks WHERE space='B'").get().n,3);
});
