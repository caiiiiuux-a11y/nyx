import test from 'node:test';
import assert from 'node:assert/strict';
import { createDockerEmbedder } from './docker-embed.mjs';

test('Docker model tags are shared across concurrent requests and refreshed after expiry', async () => {
  let tags = 0, embeds = 0;
  const request = async (_container, path) => {
    if (path === '/api/tags') { tags++; await new Promise(resolve => setTimeout(resolve, 5)); return {models:[{name:'fixture:latest',digest:`v${tags}`}]}; }
    embeds++; return {embeddings:[[1,0]]};
  };
  const embedder = createDockerEmbedder({container:'fixture',model:'fixture',request,tagCacheMs:20});
  await Promise.all([embedder.embed(['a']), embedder.embed(['b'])]);
  assert.equal(tags,1); assert.equal(embeds,2);
  assert.match(embedder.identity,/v1/);
  await new Promise(resolve => setTimeout(resolve,25));
  await embedder.embed(['c']);
  assert.equal(tags,2); assert.match(embedder.identity,/v2/);
});

test('failed model tag lookup can be retried', async () => {
  let calls = 0;
  const embedder = createDockerEmbedder({container:'fixture',model:'fixture',request:async (_c,path) => {
    if (path === '/api/tags') { if (++calls === 1) throw Error('offline'); return {models:[{name:'fixture:latest',digest:'ok'}]}; }
    return {embeddings:[[1]]};
  }});
  await assert.rejects(embedder.embed(['a']));
  assert.deepEqual(await embedder.embed(['a']),[[1]]);
});
