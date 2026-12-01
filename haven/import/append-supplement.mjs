import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// These supplemental exports use local civil time (UTC+8) with one-second precision.
function epoch(value) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const n = Date.parse(m[1] + '-' + m[2].padStart(2,'0') + '-' + m[3].padStart(2,'0') + 'T' +
    m[4].padStart(2,'0') + ':' + m[5] + ':' + m[6] + '+08:00');
  return Number.isFinite(n) ? n / 1000 : null;
}

async function append(path) {
  const data = readFileSync(path);
  const hash = createHash('sha256').update(data).digest('hex');
  const name = basename(path);
  const source = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  const conversation = /\/c\/([\da-f-]{36})(?:[/?#]|$)/i.exec(source.metadata?.link)?.[1];
  if (!conversation || !Array.isArray(source.messages)) throw Error('Unsupported supplement');
  const rows = source.messages.map((m, i) => {
    const role = {Prompt:'user', Response:'assistant'}[m.role];
    if (!role || typeof m.say !== 'string') throw Error('Invalid message');
    const time = epoch(m.time);
    return { role, text:m.say, time, raw:m.time ?? null, pointer:'/messages/' + i + '/say',
      key:JSON.stringify([role,time,m.say]) };
  });
  const counts = new Map();
  for (const r of rows) counts.set(r.key, (counts.get(r.key) ?? 0) + 1);
  const folder = fileURLToPath(new URL('../../.haven-local/', import.meta.url));
  const destination = resolve(folder, 'verbatim-with-supplements.sqlite');
  const fresh = !existsSync(destination);
  const working = fresh ? destination + '.' + randomUUID() + '.tmp' : destination;
  try {
    const stats = await populate();
    if (fresh) linkSync(working,destination);
    console.log(JSON.stringify(stats));
  } finally {
    if (fresh) rmSync(working,{force:true});
  }

  async function populate() {
    if (fresh) {
      const base = new DatabaseSync(resolve(folder,'verbatim.sqlite'), {readOnly:true});
      try { await backup(base, working); } finally { base.close(); }
    }
    const db = new DatabaseSync(working);
    let added = 0;
    try {
      db.exec('BEGIN IMMEDIATE');
      const previous = db.prepare('SELECT sha256 FROM files WHERE name=?').get(name);
      if (previous && previous.sha256 !== hash) throw Error('Source filename collision');
      if (!previous) {
        db.prepare('INSERT INTO files(name,sha256) VALUES(?,?)').run(name,hash);
        const find = db.prepare('SELECT id FROM messages WHERE conversation=? AND epoch>=? AND epoch<? AND role=? AND body=? LIMIT 2');
        const add = db.prepare('INSERT INTO messages(conversation,role,epoch,body) VALUES(?,?,?,?)');
        const cite = db.prepare('INSERT INTO sources(file,pointer,message,original_time) VALUES(?,?,?,?)');
        const fts = db.prepare('INSERT INTO search(rowid,body) VALUES(?,?)');
        for (const r of rows) {
          const hits = r.time !== null && counts.get(r.key) === 1 ? find.all(conversation,r.time,r.time+1,r.role,r.text) : [];
          let id = hits[0]?.id;
          if (hits.length !== 1) {
            id = add.run(conversation,r.role,r.time,r.text).lastInsertRowid;
            fts.run(id,r.text);
            added++;
          }
          cite.run(name,r.pointer,id,r.raw);
        }
      }
      const verify = db.prepare('SELECT m.body FROM sources s JOIN messages m ON m.id=s.message WHERE s.file=? AND s.pointer=?');
      for (const r of rows) if (verify.get(name,r.pointer)?.body !== r.text) throw Error('Source verification failed');
      db.exec('COMMIT');
      return {verified:rows.length, added, linked:rows.length-added, previouslyImported:Boolean(previous)};
    } finally { db.close(); }
  }
}

try { await append(process.argv[2]); }
catch { console.error('Supplement import failed. Check the format and local database.'); process.exitCode = 1; }
