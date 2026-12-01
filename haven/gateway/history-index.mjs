import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const MAX_CHARS = 1800;
const MAX_MESSAGES = 16;
const MAX_ROUNDS = 8;
const GAP = 30 * 60;

function epoch(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n > 1e12 ? n / 1000 : n;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time / 1000 : null;
}

function localDate(seconds, zone) {
  if (seconds == null) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(seconds * 1000));
  } catch { return new Date(seconds * 1000).toISOString().slice(0, 10); }
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
}

function pick(set, names) { return names.find(name => set.has(name)); }
function stableId(...parts) { return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32); }
function encode(value) { return JSON.stringify(value ?? []); }

function createSchema(db) {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK(source IN ('export','haven')),
      conversation_id TEXT NOT NULL,
      start_epoch REAL, end_epoch REAL, local_date TEXT, timezone TEXT,
      message_range TEXT, speakers TEXT, raw_text TEXT NOT NULL,
      messages TEXT NOT NULL, embedding BLOB, space TEXT NOT NULL DEFAULT '', route TEXT
    );
    CREATE INDEX IF NOT EXISTS chunks_lookup ON chunks(source, route, conversation_id);
    CREATE TABLE IF NOT EXISTS index_state (
      source TEXT NOT NULL, scope TEXT NOT NULL, checkpoint TEXT NOT NULL,
      PRIMARY KEY(source, scope)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
      raw_text, content='chunks', content_rowid='rowid', tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunk_fts(rowid, raw_text) VALUES(new.rowid, new.raw_text);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunk_fts(chunk_fts, rowid, raw_text) VALUES('delete', old.rowid, old.raw_text);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF raw_text ON chunks BEGIN
      INSERT INTO chunk_fts(chunk_fts, rowid, raw_text) VALUES('delete', old.rowid, old.raw_text);
      INSERT INTO chunk_fts(rowid, raw_text) VALUES(new.rowid, new.raw_text);
    END;
  `);
}

function splitMessages(messages, options) {
  const chunks = [];
  let current = [];
  let chars = 0;
  let rounds = 0;
  let previousEpoch = null;
  let offset = 0;

  const flush = () => {
    if (!current.length) return;
    const first = current[0];
    const last = current.at(-1);
    const range = `${first.id}-${last.id}:${offset}`;
    chunks.push({
      chunk_id: stableId(options.source, options.route ?? '', first.conversation_id, range),
      source: options.source,
      conversation_id: first.conversation_id,
      start_epoch: first.epoch,
      end_epoch: last.epoch,
      local_date: localDate(first.epoch, first.timezone ?? options.timezone),
      timezone: first.timezone ?? options.timezone,
      message_range: range,
      speakers: [...new Set(current.map(message => message.role))],
      raw_text: current.map(message => message.text).join('\n'),
      messages: current,
      embedding: null,
      space: options.space ?? '',
      route: options.route ?? null
    });
    current = [];
    chars = 0;
    rounds = 0;
    offset = 0;
  };

  for (const message of messages) {
    const text = message.text;
    const pieces = [];
    const charsOfText = [...text];
    for (let start = 0; start < charsOfText.length || (start === 0 && !charsOfText.length); start += MAX_CHARS) {
      pieces.push({ ...message, text: charsOfText.slice(start, start + MAX_CHARS).join(''), offset: start });
      if (!text.length) break;
    }
    for (const piece of pieces) {
      const size = [...piece.text].length;
      const gap = previousEpoch != null && piece.epoch != null && piece.epoch - previousEpoch > GAP;
      if (current.length && (piece.conversation_id !== current[0].conversation_id ||
          piece.branch !== current[0].branch || piece.timezone !== current[0].timezone || gap || current.length >= MAX_MESSAGES ||
          (rounds >= MAX_ROUNDS && piece.role === 'user') || chars + size + 1 > MAX_CHARS)) flush();
      if (!current.length) offset = piece.offset;
      current.push(piece);
      chars += size + (current.length > 1 ? 1 : 0);
      rounds += piece.role === 'user' ? 1 : 0;
      if (piece.epoch != null) previousEpoch = piece.epoch;
    }
  }
  flush();
  return chunks;
}

function upsert(index, chunks) {
  const statement = index.db.prepare(`
    INSERT INTO chunks(chunk_id,source,conversation_id,start_epoch,end_epoch,local_date,timezone,
      message_range,speakers,raw_text,messages,embedding,space,route)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(chunk_id) DO UPDATE SET
      conversation_id=excluded.conversation_id, start_epoch=excluded.start_epoch,
      end_epoch=excluded.end_epoch, local_date=excluded.local_date,
      timezone=excluded.timezone, message_range=excluded.message_range,
      speakers=excluded.speakers, raw_text=excluded.raw_text, messages=excluded.messages,
      space=CASE WHEN excluded.space='' THEN chunks.space ELSE excluded.space END,
      route=excluded.route,
      embedding=CASE WHEN chunks.raw_text=excluded.raw_text THEN chunks.embedding ELSE NULL END
    WHERE chunks.messages<>excluded.messages OR chunks.timezone<>excluded.timezone
  `);
  for (const chunk of chunks) {
    statement.run(chunk.chunk_id, chunk.source, chunk.conversation_id, chunk.start_epoch,
      chunk.end_epoch, chunk.local_date, chunk.timezone, chunk.message_range,
      encode(chunk.speakers), chunk.raw_text, encode(chunk.messages), chunk.embedding,
      chunk.space, chunk.route);
  }
  return { chunks: chunks.length };
}

function state(index, source, scope, checkpoint) {
  index.db.prepare(`INSERT INTO index_state(source,scope,checkpoint) VALUES(?,?,?)
    ON CONFLICT(source,scope) DO UPDATE SET checkpoint=excluded.checkpoint`).run(source, scope, checkpoint);
}

export function openHistoryIndex(path = ':memory:') {
  const db = new DatabaseSync(path);
  createSchema(db);
  return {
    db,
    search(query, { limit = 20, source = null, space = null, route = null } = {}) {
      const text = String(query ?? '').trim();
      if (!text) return [];
      const rows = db.prepare(`SELECT c.*, bm25(chunk_fts) AS score
        FROM chunk_fts JOIN chunks c ON c.rowid=chunk_fts.rowid
        WHERE chunk_fts MATCH ? AND (? IS NULL OR c.source=?)
          AND (? IS NULL OR c.space=?) AND (? IS NULL OR c.route=?)
        ORDER BY score LIMIT ?`).all('"' + text.replaceAll('"', '""') + '"',
        source, source, space, space, route, route, limit);
      return rows.map(row => ({ ...row, speakers: JSON.parse(row.speakers), messages: JSON.parse(row.messages) }));
    },
    close() { db.close(); }
  };
}

export function syncExport(index, sourcePath, { timezone = 'UTC', space = '' } = {}) {
  const own = typeof sourcePath === 'string';
  const db = own ? new DatabaseSync(sourcePath, { readOnly: true }) : sourcePath;
  try {
    const messageColumns = columns(db, 'messages');
    const id = pick(messageColumns, ['id', 'message_id']);
    const body = pick(messageColumns, ['body', 'text', 'content']);
    if (!id || !body) return { chunks: 0 };
    const role = pick(messageColumns, ['role', 'speaker', 'from']);
    const conversation = pick(messageColumns, ['conversation_id', 'conversation', 'chat_id', 'thread_id']) ?? id;
    const timestamp = pick(messageColumns, ['epoch', 'timestamp', 'created', 'created_at', 'ts']);
    const branch = pick(messageColumns, ['active_branch', 'branch_id', 'branch']);
    const sourceColumns = columns(db, 'sources');
    const sourceRow = sourceColumns.has('message') && sourceColumns.has('file') && sourceColumns.has('pointer')
      ? db.prepare('SELECT file,pointer FROM sources WHERE message=? ORDER BY file,pointer LIMIT 1') : null;
    const rows = db.prepare(`SELECT * FROM messages ORDER BY ${conversation},${timestamp ?? id},${id}`).all().map(row => {
      const source = sourceRow?.get(row[id]);
      return { id: String(row[id]), text: String(row[body] ?? ''), role: String(role ? row[role] ?? 'unknown' : 'unknown'),
        epoch: epoch(timestamp ? row[timestamp] : null), conversation_id: String(row[conversation] ?? row[id]),
        branch: branch ? (row[branch] === 0 ? `off:${row[id]}` : row[branch] ?? 1) : 1,
        file: row.file ?? source?.file ?? null, pointer: row.pointer ?? source?.pointer ?? null };
    });
    return reconcile(index, rows, 'export', timezone);
  } finally { if (own) db.close(); }
}

export function syncHaven(index, havenDb, { timezone = 'UTC', route, space = '' } = {}) {
  const own = typeof havenDb === 'string';
  const db = own ? new DatabaseSync(havenDb, { readOnly: true }) : havenDb;
  try {
    index.db.exec('BEGIN IMMEDIATE');
    const rows = db.prepare(`SELECT id,thread,route,created,
      json_extract(draft,'$.text') AS user_text,json_extract(draft,'$.environment.zone') AS device_zone,json_extract(answer,'$.text') AS ai_text,
      json_extract(answer,'$.ts') AS answered FROM turns
      WHERE answer IS NOT NULL ${route ? 'AND route=?' : ''} ORDER BY thread,id`).all(...(route ? [route] : []));
    const groups = new Map();
    for (const row of rows) {
      const key = `${row.route ?? ''}\0${row.thread}`;
      const list = groups.get(key) ?? [];
      const common = { conversation_id: String(row.thread), branch: 1, epoch: epoch(row.created), timezone:row.device_zone ?? timezone, route: row.route ?? null };
      list.push({ ...common, id: String(row.id * 2 - 1), text: String(row.user_text ?? ''), role: 'user' });
      list.push({ ...common, id: String(row.id * 2), text: String(row.ai_text ?? ''), epoch:epoch(row.answered) ?? common.epoch, role: 'assistant' });
      groups.set(key, list);
    }
    const result = reconcile(index, [...groups.values()].flat(), 'haven', timezone, route);
    index.db.exec('COMMIT');
    return result;
  } catch (error) {
    if (index.db.isTransaction) index.db.exec('ROLLBACK');
    throw error;
  } finally { if (own) db.close(); }
}

// Compare per conversation so an interrupted rebuild resumes without touching committed vectors.
function reconcile(index, rows, source, timezone, routeFilter) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.route ?? null,row.conversation_id]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const states = index.db.prepare('SELECT scope,checkpoint FROM index_state WHERE source=?').all(source);
  for (const row of states) {
    const [route] = JSON.parse(row.scope);
    if ((!routeFilter || route === routeFilter) && !groups.has(row.scope)) groups.set(row.scope,[]);
  }
  const prior = new Map(states.map(row => [row.scope,row.checkpoint]));
  let count = 0;
  for (const [scope,messages] of groups) {
    const [route, conversation] = JSON.parse(scope);
    const digest = createHash('sha256').update(timezone);
    for (const m of messages) digest.update(JSON.stringify(m)).update('\n');
    const checkpoint = digest.digest('hex');
    if (checkpoint === prior.get(scope)) continue;
    const chunks = splitMessages(messages,{source,timezone,route});
    const keep = new Set(chunks.map(c=>c.chunk_id));
    const ownTransaction = !index.db.isTransaction;
    if (ownTransaction) index.db.exec('BEGIN IMMEDIATE');
    try {
      for (const {chunk_id} of index.db.prepare('SELECT chunk_id FROM chunks WHERE source=? AND route IS ? AND conversation_id=?').all(source,route,conversation)) {
        if (!keep.has(chunk_id)) index.db.prepare('DELETE FROM chunks WHERE chunk_id=?').run(chunk_id);
      }
      upsert(index,chunks);
      state(index,source,scope,checkpoint);
      if (ownTransaction) index.db.exec('COMMIT');
      count += chunks.length;
    } catch(error) { if (ownTransaction) index.db.exec('ROLLBACK'); throw error; }
  }
  return {chunks:count};
}
