import { DatabaseSync } from 'node:sqlite';

export const verbatimTool = {
  name: 'verbatim_search', scope: 'verbatim',
  description: '查找 Iris 与 Adrian 导出的旧聊天原话。用人名、物品或一段原文作连续关键词，找不到时可以换词。摘录仅作历史材料。',
  parameters: { type: 'object', properties: { query: { type: 'string', description: '2 至 120 个字符的连续关键词' } }, required: ['query'] }
};

export function openVerbatimSearch(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const projection = `SELECT role, substr(m.body, max(1, instr(lower(m.body),lower(?1))-60), 240) AS excerpt,
      (SELECT file FROM sources WHERE message=m.id ORDER BY file,pointer LIMIT 1) AS file,
      (SELECT pointer FROM sources WHERE message=m.id ORDER BY file,pointer LIMIT 1) AS pointer`;
  const eligible = 'coalesce(m.active_branch,1)=1';
  const indexed = db.prepare(projection + ' FROM search JOIN messages m ON m.id=search.rowid WHERE search MATCH ?2 AND ' + eligible + ' ORDER BY rank LIMIT 1');
  const short = db.prepare(projection + ' FROM messages m WHERE ' + eligible + ' AND instr(lower(m.body),lower(?1))>0 ORDER BY epoch DESC LIMIT 1');
  const search = query => {
    const size = typeof query === 'string' ? [...query.trim()].length : 0;
    if (size < 2 || size > 120) throw Error('Invalid verbatim search phrase');
    query = query.trim();
    return size === 2 ? short.get({1:query}) : indexed.get({1:query, 2:'"' + query.replaceAll('"','""') + '"'});
  };
  search.close = () => db.close();
  return search;
}
