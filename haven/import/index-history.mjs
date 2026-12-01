import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { openHistoryIndex, syncExport, syncHaven } from '../gateway/history-index.mjs';
import { fillHistoryVectors, historyEmbedder } from '../gateway/history-vectors.mjs';

const local = name => fileURLToPath(new URL('../../.haven-local/' + name, import.meta.url));
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const index = openHistoryIndex(local('verbatim-index.sqlite'));
try {
  const archive = local(existsSync(local('verbatim-with-supplements.sqlite')) ? 'verbatim-with-supplements.sqlite' : 'verbatim.sqlite');
  if (existsSync(archive)) await syncExport(index,archive,{timezone:zone});
  if (existsSync(local('live-lab/chat.sqlite'))) await syncHaven(index,local('live-lab/chat.sqlite'),{timezone:zone});
  const total = index.db.prepare('SELECT count(*) AS chunks FROM chunks').get();
  console.log(JSON.stringify(total));
  const result = await fillHistoryVectors(index.db,historyEmbedder(),{progress: counts => console.log(JSON.stringify(counts))});
  console.log(JSON.stringify(result));
} catch {
  console.error('本机历史索引尚未完成。已提交的批次已保留，可以重新运行继续。');
  process.exitCode = 1;
} finally { index.close(); }
