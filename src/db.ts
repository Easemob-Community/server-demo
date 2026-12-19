import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    username        TEXT NOT NULL UNIQUE,
    password_hash   TEXT NOT NULL,
    easemob_user_id TEXT NOT NULL UNIQUE,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

export interface User {
  id: number;
  username: string;
  password_hash: string;
  easemob_user_id: string;
}

const insertStmt = db.prepare(
  'INSERT INTO users (username, password_hash, easemob_user_id) VALUES (?, ?, ?)',
);
const findStmt = db.prepare('SELECT * FROM users WHERE username = ?');
const findByIdStmt = db.prepare('SELECT * FROM users WHERE id = ?');

export function createUser(username: string, passwordHash: string, easemobUserId: string): void {
  insertStmt.run(username, passwordHash, easemobUserId);
}

export function findUserByUsername(username: string): User | undefined {
  return findStmt.get(username) as User | undefined;
}

// users.id doubles as the user's Agora RTC uid.
export function findUserById(id: number): User | undefined {
  return findByIdStmt.get(id) as User | undefined;
}

export function findUsersByIds(ids: number[]): User[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM users WHERE id IN (${placeholders})`).all(...ids) as User[];
}
