"""Index original chat text and retain a JSON pointer for every occurrence."""
import collections
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile

source, destination = map(Path, sys.argv[1:])
if destination.suffix != ".sqlite" or destination.resolve().is_relative_to(source.resolve()):
    raise SystemExit("Choose a .sqlite output outside the original export folder.")
shards = sorted(source.glob("conversations-*.json"))
extras = sorted(source.glob("补充*.json"))
assert shards and extras
fd, temp = tempfile.mkstemp(dir=destination.parent, suffix=".sqlite")
os.close(fd)
db = sqlite3.connect(temp)
digest = lambda data: hashlib.sha256(data).hexdigest()
db.executescript("""
CREATE TABLE files(name TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation TEXT, role TEXT, epoch REAL,
 body TEXT NOT NULL, original_id TEXT, active_branch INTEGER);
CREATE TABLE sources(file TEXT, pointer TEXT, message INTEGER NOT NULL REFERENCES messages(id),
 original_time TEXT, PRIMARY KEY(file,pointer));
CREATE INDEX chronology ON messages(conversation,epoch);
CREATE INDEX trace ON sources(message);
CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram');
""")
def records(path):
    data = path.read_bytes()
    db.execute("INSERT INTO files VALUES(?,?)", (path.name, digest(data)))
    return json.loads(data)

def add(cid, role, timestamp, body, mid=None, active=None):
    return db.execute("INSERT INTO messages(conversation,role,epoch,body,original_id,active_branch) VALUES(?,?,?,?,?,?)",
                      (cid, role, timestamp, body, mid, active)).lastrowid

def cite(path, pointer, row, timestamp):
    db.execute("INSERT INTO sources VALUES(?,?,?,?)", (path.name, pointer, row, str(timestamp)))

def key(cid, role, timestamp, body):
    return cid, role, int(timestamp), digest(body.encode())

originals = collections.defaultdict(list)
stats = []
for path in shards:
    for ci, conv in enumerate(records(path)):
        cid = conv["conversation_id"]
        nodes = conv["mapping"]
        active = set()
        node = conv.get("current_node")
        while node in nodes and node not in active:
            active.add(node)
            node = nodes[node].get("parent")
        for nid, n in nodes.items():
            msg = n.get("message") or {}
            content = msg.get("content", {})
            role = msg.get("author", {}).get("role")
            if role not in ("user","assistant") or content.get("content_type") not in ("text","multimodal_text"):
                continue
            if (msg.get("metadata") or {}).get("is_visually_hidden_from_conversation"):
                continue
            parts = content.get("parts", [])
            for i, body in enumerate(parts):
                if not isinstance(body,str) or not body.strip():
                    continue
                ts = msg.get("create_time")
                row = add(cid, role, ts, body, msg.get("id"), nid in active)
                escaped = nid.replace("~","~0").replace("/","~1")
                cite(path,f"/{ci}/mapping/{escaped}/message/content/parts/{i}",row,ts)
                if len(parts)==1 and ts is not None:
                    originals[key(cid,role,ts,body)].append(row)

zone = dt.timezone(dt.timedelta(hours=8))
for path in extras:
    x = records(path)
    match = re.search(r"/c/([0-9a-fA-F-]{36})(?:[/?#]|$)", x["metadata"]["link"])
    cid = match[1] if match else "supplement:"+path.name
    batch = []
    counts = collections.Counter()
    for i, msg in enumerate(x["messages"]):
        role = {"Prompt":"user","Response":"assistant"}[msg["role"]]
        body = msg["say"]
        try:
            ts = dt.datetime.strptime(msg["time"],"%Y/%m/%d %H:%M:%S").replace(tzinfo=zone).timestamp()
        except (KeyError, TypeError, ValueError):
            ts = None
        identity = key(cid,role,ts,body) if ts is not None else None
        counts[identity] += 1
        batch.append((i, role, body, ts, identity, msg.get("time")))
    matched = 0
    for i,role,body,ts,identity,raw_time in batch:
        hits = originals.get(identity, ())
        if len(hits)==counts[identity]==1 and db.execute("SELECT body FROM messages WHERE id=?", hits).fetchone()[0]==body:
            row = hits[0]
            matched += 1
        else:
            row = add(cid,role,ts,body)
        cite(path,f"/messages/{i}/say",row,raw_time)
    stats.append((len(batch),matched))

db.execute("INSERT INTO search(rowid,body) SELECT id,body FROM messages")
db.commit()
# Verify every indexed occurrence against its original JSON value, independently of matching.
for name, expected in db.execute("SELECT * FROM files").fetchall():
    raw = (source/name).read_bytes()
    assert digest(raw)==expected
    obj=json.loads(raw)
    for pointer, body in db.execute("SELECT pointer,body FROM sources JOIN messages ON messages.id=sources.message WHERE file=?", (name,)):
        value=obj
        for tok in pointer[1:].split("/"):
            value=value[int(tok)] if isinstance(value,list) else value[tok.replace("~1","/").replace("~0","~")]
        assert value==body
rows=db.execute("SELECT count(*) FROM messages").fetchone()[0]
refs=db.execute("SELECT count(*) FROM sources").fetchone()[0]
assert refs-rows==sum(m for _,m in stats)
assert db.execute("PRAGMA integrity_check").fetchone()==("ok",)
assert db.execute("SELECT count(*) FROM search").fetchone()[0]==rows
sample = db.execute("SELECT substr(body,1,8) FROM messages WHERE length(trim(body))>=8 LIMIT 1").fetchone()
if sample:
    assert db.execute("SELECT rowid FROM search WHERE search MATCH ? LIMIT 1",('"'+sample[0].replace('"','""')+'"',)).fetchone()
db.close()
os.replace(temp,destination)
print({"indexed_texts":rows,"verified_sources":refs,"supplements":stats})
