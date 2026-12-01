import { DatabaseSync } from 'node:sqlite';
import { openHistoryIndex, syncHaven } from './history-index.mjs';
import { createHistorySearch } from './verbatim-search.mjs';
import { fillHistoryVectors, historyEmbedder } from './history-vectors.mjs';

export function openHistoryService(indexPath, roomPath) {
  const index = openHistoryIndex(indexPath);
  let source, version, filling, retryAfter = 0;
  // A CPU cold start can take around 30 seconds before the first embedding.
  const embedder = historyEmbedder(45000);
  const writer = historyEmbedder();
  const search = createHistorySearch(index.db, { embedder });
  return async (args, context) => {
    // The chat database is created after the routes, so open its reader on first use.
    source ??= new DatabaseSync(roomPath, { readOnly:true });
    const current = source.prepare('PRAGMA data_version').get().data_version;
    if (current !== version) {
      syncHaven(index,source,{timezone:Intl.DateTimeFormat().resolvedOptions().timeZone});
      version = current;
    }
    const result = await search(args,context);
    // A temporal lookup never needs inference. New material is immediately text-searchable.
    if (args.query?.trim() && embedder.identity && !filling && Date.now() >= retryAfter &&
        index.db.prepare("SELECT 1 FROM chunks WHERE source='haven' AND (embedding IS NULL OR space<>?) LIMIT 1").get(embedder.identity)) {
      filling = fillHistoryVectors(index.db,writer,{source:'haven'}).catch(()=>{retryAfter=Date.now()+60000;}).finally(()=>{filling=undefined;});
    }
    return result;
  };
}
