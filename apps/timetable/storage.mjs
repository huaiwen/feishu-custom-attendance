import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { openDatabase } from '../../src/db/index.mjs';

export function connect(config) {
  if (config.mode === 'demo') return openDatabase(config.dbPath, { mode: 'demo' });
  // The existing directory and effective course rows stay in place. Never run
  // attendance migrations, provision an administrator or seed a missing live DB.
  if (!existsSync(config.dbPath)) throw new Error('未找到已初始化的成员库');
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.prepare('SELECT id, union_id FROM users LIMIT 0').all();
  db.prepare('SELECT user_id FROM user_course_locks LIMIT 0').all();
  return db;
}

export function openState(path) {
  const state = new DatabaseSync(path);
  state.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS login_nonces(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, sid TEXT, expires INTEGER NOT NULL, view TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, union_id TEXT NOT NULL, open_id TEXT NOT NULL,
      app_id TEXT NOT NULL, tenant TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links(
      uid TEXT PRIMARY KEY, union_id TEXT NOT NULL, app_id TEXT NOT NULL, owner TEXT NOT NULL,
      credentials TEXT, marker TEXT NOT NULL, calendar TEXT, revision INTEGER NOT NULL DEFAULT 1,
      due INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', synced INTEGER
    );
    CREATE TABLE IF NOT EXISTS events(
      uid TEXT NOT NULL REFERENCES links(uid), slot TEXT NOT NULL, start_ms INTEGER NOT NULL,
      request_id TEXT NOT NULL, event_id TEXT, fingerprint TEXT, pending_event TEXT, PRIMARY KEY(uid,slot)
    );
    CREATE TABLE IF NOT EXISTS notices(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      view TEXT NOT NULL, created INTEGER NOT NULL, delivered TEXT NOT NULL
    );
  `);
  return state;
}
