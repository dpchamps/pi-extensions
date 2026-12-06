import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

// SQLite and transcript I/O run here, not on Pi's event loop. A request owns a
// consistent index snapshot; cancellation rolls back an unfinished update.
const MAX_LINE = 16 * 1024 * 1024;
const MAX_INDEX_TEXT = 64 * 1024;
const SAMPLE = 4096;
const noFollow = constants.O_NOFOLLOW ?? 0;

function openLog(path) {
  return openSync(
    path,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow,
  );
}

function bytesAt(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let size = 0;
  while (size < length) {
    const n = readSync(fd, buffer, size, length - size, offset + size);
    if (!n) break;
    size += n;
  }
  return buffer.subarray(0, size);
}

function fingerprint(fd, offset) {
  const length = Math.min(SAMPLE, offset);
  const hash = createHash("sha256").update(bytesAt(fd, 0, length));
  if (offset > SAMPLE) hash.update(bytesAt(fd, offset - length, length));
  return hash.digest("hex");
}

// Offsets are bytes, not UTF-16 indices. Never commit a partial last line, and
// don't accumulate unbounded image/tool records while seeking a newline.
function* lines(fd, start, size) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let parts = [];
  let offset = start;
  for (let pos = start; pos < size; ) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
    if (!n) break;
    let i = 0;
    while (i < n) {
      const found = buffer.subarray(i, n).indexOf(10);
      const end = found === -1 ? n : i + found;
      if (pos + end - offset > MAX_LINE) parts = null;
      else if (parts) parts.push(Buffer.from(buffer.subarray(i, end)));
      if (found !== -1) {
        yield {
          offset,
          length: pos + end - offset,
          line: parts ? Buffer.concat(parts).toString("utf8") : null,
        };
        offset = pos + end + 1;
        parts = [];
      }
      i = end + 1;
    }
    pos += n;
  }
}

function parse(line) {
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function transcriptText(entry, maxChars) {
  const content = entry?.message?.content;
  if (typeof content === "string") return content.slice(0, maxChars + 1);
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text)
      continue;
    if (text) text += "\n";
    text += part.text.slice(0, maxChars + 1 - text.length);
    if (text.length > maxChars) break;
  }
  return text;
}

function indexable(entry) {
  if (entry.type !== "message") return false;
  const { role, stopReason } = entry.message ?? {};
  return (
    role === "user" ||
    (role === "assistant" &&
      !["error", "aborted", "length", "pending", "deferred"].includes(
        stopReason,
      ))
  );
}

function createSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY, session_id TEXT NOT NULL, leaf TEXT,
      identity TEXT NOT NULL, offset INTEGER NOT NULL, size INTEGER NOT NULL,
      mtime REAL NOT NULL, fingerprint TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS files_session_id ON files(session_id);
    CREATE TABLE IF NOT EXISTS entries (
      rowid INTEGER PRIMARY KEY, path TEXT NOT NULL, id TEXT NOT NULL, parent TEXT,
      offset INTEGER NOT NULL, length INTEGER NOT NULL, date TEXT, role TEXT, edits TEXT,
      UNIQUE(path, id)
    ) STRICT;
    CREATE VIRTUAL TABLE IF NOT EXISTS text_fts USING fts5(body, tokenize="unicode61 tokenchars '_$'");
  `);
}

function refresh(db, { cwd, sessionDir, current, action }) {
  const old = new Map(
    db
      .prepare("SELECT * FROM files")
      .all()
      .map((file) => [file.path, file]),
  );
  const paths = new Set();
  try {
    for (const file of readdirSync(sessionDir, { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".jsonl"))
        paths.add(join(sessionDir, file.name));
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  paths.add(current.path);
  const delFts = db.prepare(
    "DELETE FROM text_fts WHERE rowid IN (SELECT rowid FROM entries WHERE path = ?)",
  );
  const delEntries = db.prepare("DELETE FROM entries WHERE path = ?");
  const delFile = db.prepare("DELETE FROM files WHERE path = ?");
  const remove = (path) => {
    delFts.run(path);
    delEntries.run(path);
    delFile.run(path);
  };
  const putEntry =
    db.prepare(`INSERT OR IGNORE INTO entries(path,id,parent,offset,length,date,role,edits)
    VALUES (?,?,?,?,?,?,?,?)`);
  const putText = db.prepare("INSERT INTO text_fts(rowid,body) VALUES (?,?)");
  const putFile = db.prepare(
    "INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?)",
  );
  for (const path of old.keys()) if (!paths.has(path)) remove(path);
  let skipped = 0;
  for (const path of paths) {
    let fd;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) {
        if (old.has(path)) remove(path);
        continue;
      }
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      const previous = old.get(path);
      if (
        action !== "rebuild" &&
        previous?.identity === identity &&
        previous.size === stat.size &&
        previous.mtime === stat.mtimeMs
      )
        continue;
      fd = openLog(path);
      const opened = fstatSync(fd);
      if (
        !opened.isFile() ||
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
        opened.size < stat.size
      ) {
        if (previous) remove(path);
        skipped++;
        continue;
      }
      const append =
        action !== "rebuild" &&
        previous?.identity === identity &&
        stat.size > previous.size &&
        fingerprint(fd, previous.offset) === previous.fingerprint;
      if (!append && previous) remove(path);
      let cursor = append ? previous.offset : 0;
      let sessionId = append ? previous.session_id : undefined;
      let leaf = append ? previous.leaf : null;
      for (const { offset, length, line } of lines(fd, cursor, stat.size)) {
        cursor = offset + length + 1;
        const item = parse(line);
        if (offset === 0) {
          if (
            item?.type !== "session" ||
            ![2, 3].includes(item.version) ||
            typeof item.id !== "string" ||
            typeof item.cwd !== "string" ||
            !isAbsolute(item.cwd) ||
            canonical(item.cwd) !== cwd ||
            (path === current.path && item.id !== current.sessionId)
          )
            break;
          sessionId = item.id;
          continue;
        }
        if (
          !item ||
          typeof item.id !== "string" ||
          !(item.parentId === null || typeof item.parentId === "string")
        ) {
          // The most recent leaf is unknown until we see another complete valid entry.
          leaf = null;
          skipped++;
          continue;
        }
        const timestamp =
          typeof item.timestamp === "string" ? Date.parse(item.timestamp) : NaN;
        const date = Number.isFinite(timestamp)
          ? new Date(timestamp).toISOString()
          : null;
        const body = indexable(item)
          ? transcriptText(item, MAX_INDEX_TEXT).slice(0, MAX_INDEX_TEXT)
          : "";
        const edits =
          item.type === "context_edit" && typeof item.targetId === "string"
            ? item.targetId
            : null;
        const result = putEntry.run(
          path,
          item.id,
          item.parentId,
          offset,
          length,
          date,
          body.trim() ? item.message.role : null,
          edits,
        );
        if (result.changes && body.trim())
          putText.run(result.lastInsertRowid, body);
        leaf = item.id;
      }
      if (sessionId !== undefined) {
        putFile.run(
          path,
          sessionId,
          leaf,
          identity,
          cursor,
          stat.size,
          stat.mtimeMs,
          fingerprint(fd, cursor),
        );
      }
    } catch (error) {
      // A transcript can disappear between listing and opening. Never leave its
      // stale rows visible. Other failures roll back and fail closed.
      if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
      remove(path);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return skipped;
}

function visible(db, current, sessionId, currentOnly) {
  // Reconstruct one path per session. For today's session the live leaf is
  // authoritative, including a null leaf after /clear. Compactions aren't cuts.
  db.exec(
    "CREATE TEMP TABLE branch (rowid INTEGER PRIMARY KEY, path TEXT, edits TEXT)",
  );
  db.prepare(
    `WITH RECURSIVE walk(rowid,path,id,parent,offset,edits) AS (
    SELECT e.rowid,e.path,e.id,e.parent,e.offset,e.edits
    FROM files f JOIN entries e ON e.path=f.path AND e.id=CASE WHEN f.path=? THEN ? ELSE f.leaf END
    WHERE (? IS NULL OR f.session_id=?) AND (?=0 OR f.path=?)
      AND (f.path<>? OR f.session_id=?)
      AND (SELECT count(*) FROM files g WHERE g.session_id=f.session_id)=1
    UNION ALL
    SELECT p.rowid,p.path,p.id,p.parent,p.offset,p.edits
    FROM walk JOIN entries p ON p.path=walk.path AND p.id=walk.parent AND p.offset<walk.offset
  ) INSERT INTO branch SELECT rowid,path,edits FROM walk`,
  ).run(
    current.path,
    current.leafId,
    sessionId,
    sessionId,
    currentOnly ? 1 : 0,
    current.path,
    current.path,
    current.sessionId,
  );
  db.exec(
    "CREATE INDEX temp.branch_edits ON branch(path,edits) WHERE edits IS NOT NULL",
  );
}

const notEdited =
  "NOT EXISTS (SELECT 1 FROM branch x WHERE x.path=e.path AND x.edits=e.id)";

function search(db, current, params) {
  const terms = (params.query.match(/"[^"]+"|[^\s"]+/gu) ?? [])
    .map((word) => (word.startsWith('"') ? word.slice(1, -1) : word))
    .filter((word) => /[\p{L}\p{N}\p{M}_$]/u.test(word));
  if (!terms.length)
    throw new Error(
      "Enter words, a quoted phrase, or a code symbol to search.",
    );
  const match = terms
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" AND ");
  for (const day of [params.from, params.to]) {
    if (day === undefined) continue;
    const date = new Date(`${day}T00:00:00.000Z`);
    if (!Number.isFinite(+date) || !date.toISOString().startsWith(`${day}T`))
      throw new Error(
        "Date filters must be valid UTC dates in YYYY-MM-DD format.",
      );
  }
  if (params.from && params.to && params.from > params.to)
    throw new Error("The from date must not be after the to date.");
  visible(db, current, null, params.scope === "current");
  const role = params.role ?? null;
  const from = params.from ? `${params.from}T00:00:00.000Z` : null;
  const to = params.to ? `${params.to}T23:59:59.999Z` : null;
  const limit = params.limit ?? 8;
  const hits = db
    .prepare(
      `SELECT f.session_id AS sessionId,e.id AS entryId,e.role,e.date AS timestamp,
      snippet(text_fts,0,'[',']','…',24) AS snippet
    FROM text_fts JOIN branch b ON b.rowid=text_fts.rowid
      JOIN entries e ON e.rowid=b.rowid JOIN files f ON f.path=e.path
    WHERE text_fts MATCH ? AND (? IS NULL OR e.role=?) AND (? IS NULL OR e.date>=?)
      AND (? IS NULL OR e.date<=?) AND ${notEdited}
    ORDER BY bm25(text_fts), e.date DESC, f.session_id, e.id LIMIT ?`,
    )
    .all(match, role, role, from, from, to, to, limit + 1);
  return {
    hits: hits
      .slice(0, limit)
      .map((hit) => ({ ...hit, snippet: clip(hit.snippet, 500) })),
    more: hits.length > limit,
  };
}

function clip(text, n) {
  if (text.length <= n) return text;
  // Don't end mid-surrogate when clipping emoji and other supplementary chars.
  let end = n - 1;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end--;
  return `${text.slice(0, end)}…`;
}

function read(db, current, params) {
  visible(db, current, params.sessionId, false);
  const target = db
    .prepare(
      `SELECT e.path,e.offset FROM branch b JOIN entries e ON e.rowid=b.rowid
    WHERE e.id=? AND e.role IS NOT NULL AND ${notEdited}`,
    )
    .get(params.entryId);
  if (!target)
    throw new Error(
      "Entry not found on a searchable branch in this checkout. Search again for an available reference.",
    );
  const sql = `SELECT e.id,e.role,e.date AS timestamp,e.offset,e.length FROM branch b JOIN entries e ON e.rowid=b.rowid
    WHERE e.path=? AND e.role IS NOT NULL AND ${notEdited}`;
  const before = db
    .prepare(`${sql} AND e.offset<? ORDER BY e.offset DESC LIMIT ?`)
    .all(target.path, target.offset, params.before ?? 3)
    .reverse();
  const after = db
    .prepare(`${sql} AND e.offset>=? ORDER BY e.offset LIMIT ?`)
    .all(target.path, target.offset, (params.after ?? 3) + 1);
  const rows = [...before, ...after];
  const budget = Math.min(3000, Math.floor(12000 / rows.length));
  let fd;
  try {
    fd = openLog(target.path);
    const stat = fstatSync(fd);
    const file = db
      .prepare("SELECT identity,offset,fingerprint FROM files WHERE path=?")
      .get(target.path);
    if (
      !stat.isFile() ||
      `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` !== file.identity ||
      stat.size < file.offset ||
      fingerprint(fd, file.offset) !== file.fingerprint
    )
      throw new Error("Transcript changed; search again.");
    const messages = rows.map((row) => {
      const item = parse(bytesAt(fd, row.offset, row.length).toString("utf8"));
      if (
        item?.id !== row.id ||
        !indexable(item) ||
        item.message.role !== row.role
      )
        throw new Error("Transcript changed; search again.");
      const text = transcriptText(item, budget);
      const truncated = text.length > budget;
      return {
        entryId: row.id,
        role: row.role,
        timestamp: row.timestamp,
        text: clip(text, budget),
        truncated,
      };
    });
    return { sessionId: params.sessionId, entryId: params.entryId, messages };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function run(request) {
  const root = dirname(request.dbPath);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  closeSync(
    openSync(
      request.dbPath,
      constants.O_CREAT | constants.O_RDWR | noFollow,
      0o600,
    ),
  );
  chmodSync(request.dbPath, 0o600);
  const db = new DatabaseSync(request.dbPath);
  try {
    createSchema(db);
    db.exec("BEGIN IMMEDIATE");
    const skipped = refresh(db, request);
    // Commit the index even if the requested entry is missing or search is invalid.
    db.exec("COMMIT");
    db.exec("BEGIN");
    if (request.action === "search")
      return search(db, request.current, request.params);
    if (request.action === "read")
      return read(db, request.current, request.params);
    return {
      sessions: db.prepare("SELECT count(*) AS n FROM files").get().n,
      entries: db.prepare("SELECT count(*) AS n FROM text_fts").get().n,
      skipped,
    };
  } finally {
    db.close();
  }
}

try {
  parentPort.postMessage({ value: run(workerData) });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
