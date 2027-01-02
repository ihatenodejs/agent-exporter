import {Database} from 'bun:sqlite';

const BUSY_TIMEOUT_MS = 5000;

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      harness TEXT,
      project TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL,
      timestamp INTEGER NOT NULL,
      date TEXT NOT NULL,
      created_at INTEGER DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date);
    CREATE INDEX IF NOT EXISTS idx_messages_provider ON messages(provider);
    CREATE INDEX IF NOT EXISTS idx_messages_model ON messages(model);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);

    CREATE TABLE IF NOT EXISTS sync_state (
      provider TEXT PRIMARY KEY,
      last_sync_timestamp INTEGER NOT NULL,
      last_message_id TEXT
    );

    CREATE TABLE IF NOT EXISTS harness_state (
      name TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS model_pricing (
      model TEXT PRIMARY KEY,
      input_per_1m REAL NOT NULL,
      output_per_1m REAL NOT NULL,
      cache_write_per_1m REAL NOT NULL DEFAULT 0,
      cache_read_per_1m REAL NOT NULL DEFAULT 0,
      provider_name TEXT,
      litellm_model TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pricing_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_sync_timestamp INTEGER NOT NULL
    );
`;

export function initializeDatabase(dbPath: string): Database {
  const db = new Database(dbPath);

  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run('BEGIN IMMEDIATE');
    try {
      db.run(SCHEMA_SQL);
      const messageColumns = db
        .prepare('PRAGMA table_info(messages)')
        .all() as {
        name: string;
      }[];
      if (!messageColumns.some((column) => column.name === 'harness')) {
        db.run('ALTER TABLE messages ADD COLUMN harness TEXT');
      }
      if (!messageColumns.some((column) => column.name === 'project')) {
        db.run('ALTER TABLE messages ADD COLUMN project TEXT');
      }
      db.run(
        'CREATE INDEX IF NOT EXISTS idx_messages_harness ON messages(harness)',
      );
      db.run(
        'CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project)',
      );
      db.run('COMMIT');
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // SQLite may already have rolled back a failed transaction.
      }
      throw error;
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
