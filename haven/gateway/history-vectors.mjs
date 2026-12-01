import { createLocalEmbedder } from './archive-search.mjs';

// All inference goes through the loopback-only or local Docker adapter.
export async function fillHistoryVectors(db, embedder, { source, batchSize = 6, maxBatches = Infinity, progress } = {}) {
  const filter = source ? ' AND source=?' : '';
  const params = source ? [source] : [];
  const pending = db.prepare('SELECT chunk_id,raw_text FROM chunks WHERE (embedding IS NULL OR space<>?)' + filter + ' ORDER BY rowid LIMIT ?');
  const save = db.prepare('UPDATE chunks SET embedding=?,space=? WHERE chunk_id=? AND raw_text=?');
  const count = db.prepare('SELECT count(*) AS total, count(CASE WHEN embedding IS NOT NULL AND space=? THEN 1 END) AS ready FROM chunks WHERE 1=1' + filter);
  let completed = 0;
  // Probe the installed model once, even when resuming a fully populated old space.
  if (!embedder.identity) await embedder.embed(['本机索引版本']);
  let space = embedder.identity;
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = pending.all(space, ...params, batchSize);
    if (!rows.length) break;
    const vectors = await embedder.embed(rows.map(row => row.raw_text));
    if (!Array.isArray(vectors) || vectors.length !== rows.length || !embedder.identity) throw Error('Incomplete local embeddings');
    space = embedder.identity;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i=0; i<rows.length; i++) {
        const vector = vectors[i];
        if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw Error('Invalid local vector');
        const norm = Math.sqrt(vector.reduce((sum,x) => sum+x*x,0));
        if (!norm) throw Error('Empty local vector');
        const bytes = Buffer.from(Float32Array.from(vector, x => x/norm).buffer);
        completed += save.run(bytes,space,rows[i].chunk_id,rows[i].raw_text).changes;
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    if (progress && batch % 20 === 0) progress(count.get(space,...params));
  }
  return { completed, ...count.get(space,...params) };
}

export function historyEmbedder(timeout) {
  return createLocalEmbedder({timeout, model: process.env.HAVEN_HISTORY_EMBED_MODEL || 'bge-m3',
    container: process.env.HAVEN_HISTORY_EMBED_CONTAINER || process.env.HAVEN_EMBEDDING_CONTAINER});
}
