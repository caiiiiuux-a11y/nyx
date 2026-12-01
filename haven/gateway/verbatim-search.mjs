import { DatabaseSync } from 'node:sqlite';

export class HistoryInputError extends Error {}

export const verbatimTool = {
  name: 'verbatim_search', scope: 'verbatim',
  description: '查找旧聊天、往事细节、情绪经过或原话时优先使用本工具；记忆库里没有整理过或只有零碎要点的内容通常能在这里找到。本轮最多有效调用 2 次；取得可靠原话后停止查找，若仍未找到则直接说明没找到，绝不靠相似记忆补写。用户没有限定聊天发生时间时不要传 start_time 或 end_time，不得根据问题主题猜测时间范围。刚刚、上一句、前面那个等当前缓冲的问题直接看当前上下文，不调用此工具。只有时间时只传时间界限；有主题时传完整问题 query，可加时间界限和人名、暗号等关键词。根据设备日期和时区推算边界，例如今天上午用当地当天 05:00–12:00，某个月用该月起止日期。结果包含日期、说话人和出处。',
  parameters: { type: 'object', properties: {
    query: { type: 'string', description: '完整问题，1 至 400 字符' },
    keywords: { type: 'array', items: { type: 'string' }, description: '人名、物品或原话关键词，最多 8 个' },
    start_time: { type: 'string', description: '起始日期或 ISO 时间；无偏移时按设备时区' },
    end_time: { type: 'string', description: '结束日期或 ISO 时间；无偏移时按设备时区' },
    limit: { type: 'integer', description: '返回片段数，默认 5，最多 8' }
  } }
};

// Legacy synchronous phrase search remains available to existing callers.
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

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const fillers = new Set(['我们','你们','这个','那个','什么','怎么','时候','以前','之前','记得','请问','聊天','说过','提到','the','what','when','that','about']);
function termsFor(query, supplied) {
  const words = [...(Array.isArray(supplied) ? supplied.slice(0, 8) : []),
    ...[...segmenter.segment(query)].filter(x => x.isWordLike).map(x => x.segment)];
  return [...new Set(words.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => {
    const n = [...x].length;
    return n >= 1 && n <= 80 && (n >= 2 || [...query.trim()].length === 1 || (Array.isArray(supplied) && supplied.includes(x))) && !fillers.has(x.toLowerCase());
  }))].slice(0, 12);
}
function dateBoundary(value, timezone, next = false) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return null;
  if (typeof value !== 'string') throw new HistoryInputError('Invalid history date');
  value = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/i.exec(value);
  if (!match) throw new HistoryInputError('Invalid history date');
  const [,ys,ms,ds,hs,mins,secs,fract,offset] = match;
  const [y,m,d,h,minute,sec] = [ys,ms,ds,hs ?? '0',mins ?? '0',secs ?? '0'].map(Number);
  const millis = Number((fract ?? '').padEnd(3,'0'));
  const check = new Date(Date.UTC(y,m-1,d,h,minute,sec,millis));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m-1 || check.getUTCDate() !== d || h > 23 || minute > 59 || sec > 59) throw new HistoryInputError('Invalid history date');
  if (offset) {
    const instant = Date.parse(value.replace(' ','T'));
    if (!Number.isFinite(instant)) throw new HistoryInputError('Invalid history date');
    return instant / 1000 + (next ? 0.001 : 0);
  }
  const dateOnly = hs === undefined;
  const target = Date.UTC(y,m-1,d + (next && dateOnly ? 1 : 0),h,minute,sec,millis);
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-CA', { timeZone:timezone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' }); }
  catch { throw new HistoryInputError('Invalid history timezone'); }
  let instant = target, adjustment;
  for (let i=0; i<6; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(instant)).map(x => [x.type, x.value]));
    const represented = Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second,millis);
    adjustment = target - represented;
    instant += adjustment;
    if (!adjustment) break;
  }
  // Reject non-existent wall times during daylight-saving transitions.
  if (adjustment) throw new HistoryInputError('Invalid history date in timezone');
  return instant / 1000 + (next && !dateOnly ? 0.001 : 0);
}
function normalized(value) {
  if (!Array.isArray(value) || !value.length || value.length > 16384 || !value.every(Number.isFinite)) throw Error('Invalid embedding');
  const length = Math.hypot(...value);
  if (!length || !Number.isFinite(length)) throw Error('Invalid embedding');
  return value.map(x => x / length);
}
function similarity(blob, vector) {
  if (!(blob instanceof Uint8Array) || blob.byteLength !== vector.length * 4) return null;
  const data = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  let dot = 0;
  for (let i=0; i<vector.length; i++) {
    const x = data.getFloat32(i*4, true);
    if (!Number.isFinite(x)) return null;
    dot += x*vector[i];
  }
  return dot; // fillHistoryVectors stores unit vectors.
}
// The index is local and contains precomputed vectors. Only the question is embedded at query time.
export function createHistorySearch(indexDb, { embedder } = {}) {
  return async (args, { timezone = 'Asia/Singapore', excludeIds = [], beforeId = null, thread, route } = {}) => {
    timezone = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'Asia/Singapore';
    const query = typeof args === 'string' ? args : (args?.query ?? '');
    if (typeof query !== 'string' || [...query.trim()].length > 400) throw new HistoryInputError('Invalid history query');
    const from = dateBoundary(args?.start_time ?? args?.date_from, timezone);
    const to = dateBoundary(args?.end_time ?? args?.date_to, timezone, true);
    if (!query.trim() && from === null && to === null) throw new HistoryInputError('History query or time required');
    const limit = args?.limit === '' || args?.limit == null ? 5 : args.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new HistoryInputError('Invalid history limit');
    if (from !== null && to !== null && from >= to) throw new HistoryInputError('Invalid history date range');
    const terms = termsFor(query, args?.keywords);
    // Route is mandatory for Haven chunks. Exported conversations are shared history.
    const where = `(source='export' OR (source='haven' AND route=?)) AND (? IS NULL OR end_epoch>=?) AND (? IS NULL OR start_epoch<?)`;
    const params = [route ?? null, from, from, to, to];
    const lexical = new Map();
    // Full literal phrase is independently recalled, in addition to segmented terms.
    const phrases = [...new Set([...(query.trim() ? [query.trim()] : []), ...terms])];
    for (const term of phrases) {
      const n = [...term].length;
      let rows;
      if (n >= 3) {
        rows = indexDb.prepare(`SELECT c.rowid AS rid, c.raw_text, c.end_epoch FROM chunk_fts JOIN chunks c ON c.rowid=chunk_fts.rowid WHERE chunk_fts MATCH ? AND ${where} ORDER BY rank LIMIT 200`).all('"' + term.replaceAll('"','""') + '"', ...params);
      } else {
        // Trigram FTS cannot index short words. Inspect every match before ranking;
        // selecting the first 30 would bias results towards insertion order.
        rows = indexDb.prepare(`SELECT rowid AS rid,raw_text,end_epoch FROM chunks WHERE ${where} AND instr(lower(raw_text),lower(?))>0`).all(...params, term);
      }
      for (const row of rows) {
        const lower = row.raw_text.toLowerCase();
        const coverage = terms.reduce((sum, t) => sum + Number(lower.includes(t.toLowerCase())), 0);
        const exact = lower.includes(query.trim().toLowerCase()) ? 1 : 0;
        const old = lexical.get(row.rid);
        const item = {id:row.rid, coverage, exact, epoch:row.end_epoch ?? 0};
        if (!old || item.coverage > old.coverage) lexical.set(row.rid,item);
      }
    }
    const lexicalRank = [...lexical.values()].sort((a,b) => b.exact-a.exact || b.coverage-a.coverage || b.epoch-a.epoch).slice(0,30).map(x => x.id);
    let semanticRank = [], mode = 'lexical', notice;
    if (query.trim() && embedder !== false && embedder) {
      try {
        const vector = normalized((await embedder.embed([query]))[0]);
        const space = embedder.identity;
        if (!space) throw Error('Missing embedding identity');
        const ranked = [];
        let vectorCount = 0;
        for (const row of indexDb.prepare(`SELECT rowid AS rid, embedding FROM chunks WHERE ${where} AND space=? AND embedding IS NOT NULL
          AND (length(raw_text)>12 OR trim(raw_text,' ，。！？～~！!.') NOT IN ('哥哥','蹭蹭','嗯嗯','嘿嘿','哈哈','好的','好呀','嗯','好') OR json_array_length(messages)>1)`).iterate(...params, space)) {
          vectorCount++;
          const score = similarity(row.embedding, vector);
          if (score !== null && score >= 0.3) {
            // Keep only the best 30 rather than sorting the entire vector index.
            let at = ranked.findIndex(item => score > item[1]);
            if (at < 0) at = ranked.length;
            if (at < 30) ranked.splice(at, 0, [row.rid,score]);
            if (ranked.length > 30) ranked.pop();
          }
        }
        semanticRank = ranked.map(([id]) => id);
        if (vectorCount) {
          mode = 'hybrid';
          if (indexDb.prepare(`SELECT 1 FROM chunks WHERE ${where} AND (embedding IS NULL OR space<>?) LIMIT 1`).get(...params,space)) {
            notice = '部分片段还在本机建立向量；这些片段目前可以按文字和日期查找。';
          }
        }
        else notice = '没有与当前模型匹配的向量索引，本次按文字检索。';
      } catch (error) {
        notice = error?.name === 'TimeoutError' ? '本机向量请求超时，本次按文字检索。' : '本机向量服务暂不可用，本次按文字检索。';
      }
    } else if (query.trim()) notice = '本次按文字检索。';
    const combined = new Map();
    for (const list of [lexicalRank,semanticRank]) for (const [i,id] of list.entries()) combined.set(id,(combined.get(id) ?? 0)+1/(60+i+1));
    const details = indexDb.prepare('SELECT raw_text,end_epoch,source,messages FROM chunks WHERE rowid=?');
    if (query.trim()) for (const [id,score] of combined) {
      const row = details.get(id);
      const exact = row.raw_text.toLowerCase().includes(query.trim().toLowerCase()) ? 0.002 : 0;
      const dateQuestion = /生日|出生|周年|日期|哪(?:一|几)天|几月|什么时候|\b(?:birthday|born|anniversary|date|when)\b/iu.test(query);
      const dateEvidence = dateQuestion && /(?:\d{1,4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)?|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}\b/iu.test(row.raw_text) ? 0.004 : 0;
      const recency = Number.isFinite(row.end_epoch) ? Math.max(0, Math.min(1, row.end_epoch / 2000000000)) * 0.0001 : 0;
      let alternate = false;
      if (row.source === 'export') {
        try { alternate = JSON.parse(row.messages).some(m => String(m.branch).startsWith('off:')); } catch {}
      }
      combined.set(id, score + exact + dateEvidence + recency - (alternate ? 0.0005 : 0));
    }
    const ids = query.trim() ? [...combined].sort((a,b) => b[1]-a[1]).map(([id]) => id) : indexDb.prepare(`SELECT rowid AS rid FROM chunks WHERE ${where} ORDER BY end_epoch DESC,rowid DESC`).iterate(...params);
    if (!query.trim()) mode = 'time';
    const get = indexDb.prepare('SELECT chunk_id,source,conversation_id,start_epoch,end_epoch,message_range,messages FROM chunks WHERE rowid=?');
    const excluded = new Set(excludeIds.map(String));
    const seen = new Set(), selected = [];
    for (const item of ids) {
      const row = get.get(item.rid ?? item);
      let messages;
      try { messages = JSON.parse(row.messages); } catch { continue; }
      if (!Array.isArray(messages)) continue;
      const originalLength = messages.length;
      messages = messages.filter(m => typeof m.text === 'string' && m.text.trim() &&
        !(row.source === 'haven' && row.conversation_id === thread &&
          (excluded.has(String(m.id)) || (Number.isSafeInteger(beforeId) && Number(m.id) >= beforeId))) &&
        (from === null || (Number.isFinite(m.epoch) && m.epoch >= from)) &&
        (to === null || (Number.isFinite(m.epoch) && m.epoch < to)));
      // When a boundary splits a chunk, its old vector can describe text outside
      // the requested time/window. Require a literal clue in the surviving text.
      if (query.trim() && messages.length < originalLength &&
          !messages.some(m => phrases.some(term => m.text.toLowerCase().includes(term.toLowerCase())))) continue;
      messages = messages.filter(m => {
        // Overlapping chunks may repeat a whole message, but distinct slices of a
        // long message must remain available even when their IDs are identical.
        const key = JSON.stringify([row.source,row.conversation_id,m.id,m.offset ?? 0,m.text]);
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      if (!messages.length) continue;
      selected.push({row,messages});
      if (selected.length >= limit) break;
    }
    const hits = [];
    const perHit = query.trim() ? Math.floor(3600 / Math.max(1,selected.length)) : 1800;
    for (const {row,messages} of selected) {
      let remaining = perHit;
      const chosen = [];
      // Reserve space for a match and its nearest turns before earlier unrelated text.
      let focus = 0;
      if (query.trim()) {
        let best = -1;
        for (const [i,m] of messages.entries()) {
          const lower = m.text.toLowerCase();
          const score = terms.reduce((n,t) => n + Number(lower.includes(t.toLowerCase())),0) + (lower.includes(query.trim().toLowerCase()) ? 2 : 0);
          if (score > best) { best = score; focus = i; }
        }
      }
      const order = query.trim() ? messages.map((_,i) => i).sort((a,b) => Math.abs(a-focus)-Math.abs(b-focus) || a-b) : messages.map((_,i) => i);
      for (const i of order) {
        if (remaining <= 0) break;
        const m = messages[i];
        const available = query.trim() ? Math.min(remaining, Math.max(100,Math.floor(perHit / Math.min(messages.length,3)))) : remaining;
        const chars = [...m.text];
        let start = 0;
        if (query.trim() && chars.length > available) {
          const lower = m.text.toLowerCase();
          let position = lower.indexOf(query.trim().toLowerCase());
          if (position < 0) for (const term of terms) { position = lower.indexOf(term.toLowerCase()); if (position >= 0) break; }
          if (position >= 0) start = Math.max(0,[...m.text.slice(0,position)].length - Math.floor(available/3));
        }
        const text = chars.slice(start,start+available).join('');
        if (!text) continue;
        remaining -= [...text].length;
        const lowerText = text.toLowerCase();
        let matchAt = query.trim() ? lowerText.indexOf(query.trim().toLowerCase()) : -1;
        if (query.trim() && matchAt < 0) for (const term of terms) {
          matchAt = lowerText.indexOf(term.toLowerCase());
          if (matchAt >= 0) break;
        }
        chosen.push({index:i, id:m.id, role:m.role, epoch:m.epoch ?? null, text, offset:(m.offset ?? 0)+start,
          ...(matchAt >= 0 && {match_offset:[...text.slice(0,matchAt)].length}),
          ...(m.file && {file:m.file}), ...(m.pointer && {pointer:m.pointer}),
          truncated: start > 0 || start + [...text].length < chars.length });
      }
      chosen.sort((a,b) => a.index-b.index);
      const context = chosen.map(({index,...m}) => m);
      if (!context.length) continue;
      const times = context.map(m => m.epoch).filter(Number.isFinite);
      const first = times.length ? Math.min(...times) : null;
      const last = times.length ? Math.max(...times) : null;
      const format = epoch => epoch === null ? null : new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(epoch*1000));
      const alternate = row.source === 'export' && messages.some(m => String(m.branch).startsWith('off:'));
      hits.push({ chunk_id:row.chunk_id, source:row.source, ...(alternate && {alternate:true}), thread:row.conversation_id,
        start_epoch:first, end_epoch:last, start_time:format(first), end_time:format(last), timezone,
        message_range: { first:context[0].id, last:context.at(-1).id }, messages:context });
    }
    return { hits, mode, ...(notice && { notice }) };
  };
}
