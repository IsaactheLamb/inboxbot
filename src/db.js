import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config, DEFAULT_COLUMN } from './config.js';

fs.mkdirSync(path.dirname(path.resolve(config.databasePath)), { recursive: true });

export const db = new Database(config.databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    text        TEXT    NOT NULL,
    column_id   TEXT    NOT NULL,
    position    REAL    NOT NULL,
    source      TEXT    NOT NULL DEFAULT 'telegram',
    message_id  INTEGER,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notes_board
    ON notes (user_id, column_id, position);
`);

const now = () => Date.now();

// Cards are sorted by `position` ascending. Inserting between two cards takes
// the midpoint of their positions, so a move only ever rewrites one row. When
// repeated halving exhausts float precision, renormalize() spreads the column
// back out over whole numbers.
const STEP = 1000;
const MIN_GAP = 0.0001;

const stmt = {
  listByUser: db.prepare(
    `SELECT id, text, column_id, position, created_at, updated_at
       FROM notes WHERE user_id = ? ORDER BY column_id, position ASC`,
  ),
  getById: db.prepare(`SELECT * FROM notes WHERE id = ? AND user_id = ?`),
  insert: db.prepare(
    `INSERT INTO notes (user_id, text, column_id, position, source, message_id, created_at, updated_at)
     VALUES (@user_id, @text, @column_id, @position, @source, @message_id, @created_at, @updated_at)`,
  ),
  updateText: db.prepare(
    `UPDATE notes SET text = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
  ),
  updatePlacement: db.prepare(
    `UPDATE notes SET column_id = ?, position = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
  ),
  remove: db.prepare(`DELETE FROM notes WHERE id = ? AND user_id = ?`),
  minPosition: db.prepare(
    `SELECT MIN(position) AS value FROM notes WHERE user_id = ? AND column_id = ?`,
  ),
  columnOrdered: db.prepare(
    `SELECT id, position FROM notes WHERE user_id = ? AND column_id = ? ORDER BY position ASC`,
  ),
  countByColumn: db.prepare(
    `SELECT column_id, COUNT(*) AS count FROM notes WHERE user_id = ? GROUP BY column_id`,
  ),
};

function renormalize(userId, columnId) {
  const rows = stmt.columnOrdered.all(userId, columnId);
  const ts = now();
  const write = db.transaction(() => {
    rows.forEach((row, index) => {
      stmt.updatePlacement.run(columnId, (index + 1) * STEP, ts, row.id, userId);
    });
  });
  write();
  return rows.map((row, index) => ({ id: row.id, position: (index + 1) * STEP }));
}

export function listNotes(userId) {
  return stmt.listByUser.all(userId).map(toApi);
}

export function getNote(userId, id) {
  const row = stmt.getById.get(id, userId);
  return row ? toApi(row) : null;
}

export function createNote(userId, text, { source = 'telegram', messageId = null, columnId = DEFAULT_COLUMN } = {}) {
  // New captures go to the top of the column so the newest thought is the
  // first thing you see when you open the board.
  const min = stmt.minPosition.get(userId, columnId)?.value;
  const position = min === null || min === undefined ? STEP : min - STEP;
  const ts = now();
  const info = stmt.insert.run({
    user_id: userId,
    text,
    column_id: columnId,
    position,
    source,
    message_id: messageId,
    created_at: ts,
    updated_at: ts,
  });
  return getNote(userId, info.lastInsertRowid);
}

export function updateNoteText(userId, id, text) {
  const info = stmt.updateText.run(text, now(), id, userId);
  return info.changes > 0 ? getNote(userId, id) : null;
}

/**
 * Move a note to `columnId`, landing at index `index` within that column
 * (0 = top). Returns the moved note, or null if it does not belong to the user.
 */
export function moveNote(userId, id, columnId, index) {
  const existing = stmt.getById.get(id, userId);
  if (!existing) return null;

  const siblings = stmt.columnOrdered.all(userId, columnId).filter((row) => row.id !== id);
  const target = Math.max(0, Math.min(index, siblings.length));
  const before = target > 0 ? siblings[target - 1].position : null;
  const after = target < siblings.length ? siblings[target].position : null;

  let position;
  if (before === null && after === null) position = STEP;
  else if (before === null) position = after - STEP;
  else if (after === null) position = before + STEP;
  else position = (before + after) / 2;

  stmt.updatePlacement.run(columnId, position, now(), id, userId);

  if (before !== null && after !== null && Math.abs(after - before) < MIN_GAP) {
    renormalize(userId, columnId);
  }
  return getNote(userId, id);
}

export function deleteNote(userId, id) {
  return stmt.remove.run(id, userId).changes > 0;
}

export function countsByColumn(userId) {
  const out = {};
  for (const row of stmt.countByColumn.all(userId)) out[row.column_id] = row.count;
  return out;
}

function toApi(row) {
  return {
    id: row.id,
    text: row.text,
    column: row.column_id,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
