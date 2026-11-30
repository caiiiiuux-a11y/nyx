// The Gateway owns this room's identity. A route profile never selects a persona.
export function createPersonaStore(db, transaction, RequestError) {
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS persona(id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS persona_version(
        persona_id TEXT NOT NULL REFERENCES persona(id), version INTEGER NOT NULL,
        instructions TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(persona_id, version)
      );
      CREATE TRIGGER IF NOT EXISTS persona_no_edit BEFORE UPDATE ON persona_version
        BEGIN SELECT RAISE(ABORT,'Persona versions are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS persona_no_delete BEFORE DELETE ON persona_version
        BEGIN SELECT RAISE(ABORT,'Persona versions are immutable'); END;
      INSERT OR IGNORE INTO persona VALUES('adrian','Adrian');
      INSERT OR IGNORE INTO persona_version VALUES('adrian',1,'',CURRENT_TIMESTAMP);
    `);
    for (const [table, pending] of [['turns', 'answer IS NULL'], ['regenerations', "answer=''"]]) {
      if (!db.prepare('PRAGMA table_info(' + table + ')').all().some(row => row.name === 'persona_version')) {
        db.exec('ALTER TABLE ' + table + ' ADD COLUMN persona_version INTEGER');
        db.exec('UPDATE ' + table + ' SET persona_version=1 WHERE ' + pending);
      }
    }
  });
  const columns = "SELECT persona_id AS personaId,version,instructions,created_at AS createdAt FROM persona_version WHERE persona_id='adrian'";
  const latest = db.prepare(columns + ' ORDER BY version DESC LIMIT 1');
  const byVersion = db.prepare(columns + ' AND version=?');
  function read(version) {
    const record = version === undefined ? latest.get() : byVersion.get(version);
    if (!record) throw new RequestError(404, '找不到指定版本的角色档案');
    return record;
  }
  function append(input) {
    const { instructions, expectedVersion } = input ?? {};
    if (typeof instructions !== 'string') throw new RequestError(400, '角色指令须为文字');
    return transaction(() => {
      const current = read();
      if (current.version !== expectedVersion) throw new RequestError(409, '档案已换版，请重新读取');
      const version = current.version + 1;
      db.prepare("INSERT INTO persona_version VALUES('adrian',?,?,CURRENT_TIMESTAMP)").run(version, instructions);
      return read(version);
    });
  }
  function versions() {
    return db.prepare(columns + ' ORDER BY version DESC').all().map(record => ({
      ...record, characterCount: Array.from(record.instructions).length
    }));
  }
  return { read, append, versions };
}
