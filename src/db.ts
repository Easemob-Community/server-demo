// server-demo SQLite 数据库访问层：维护用户表（含昵称、头像、个人签名）并提供模糊搜索与资料更新。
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
    nickname        TEXT NOT NULL DEFAULT '',
    avatar_url      TEXT NOT NULL DEFAULT '',
    signature       TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// 向后兼容已有 SQLite 库：检查并自动补齐 nickname / avatar_url / signature 列
const existingCols = new Set(
  (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name),
);
if (!existingCols.has('nickname')) {
  db.exec("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
}
if (!existingCols.has('avatar_url')) {
  db.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''");
}
if (!existingCols.has('signature')) {
  db.exec("ALTER TABLE users ADD COLUMN signature TEXT NOT NULL DEFAULT ''");
}

/** 数据库用户实体 */
export interface User {
  id: number;
  username: string;
  password_hash: string;
  easemob_user_id: string;
  nickname: string;
  avatar_url: string;
  signature: string;
}

const insertStmt = db.prepare(
  'INSERT INTO users (username, password_hash, easemob_user_id, nickname) VALUES (?, ?, ?, ?)',
);
const findStmt = db.prepare('SELECT * FROM users WHERE username = ?');
const findByIdStmt = db.prepare('SELECT * FROM users WHERE id = ?');
const updateProfileStmt = db.prepare(
  'UPDATE users SET nickname = ?, avatar_url = ?, signature = ? WHERE id = ?',
);
const searchStmt = db.prepare(
  `SELECT * FROM users
   WHERE id != ?
     AND (username LIKE ? COLLATE NOCASE OR nickname LIKE ? COLLATE NOCASE)
   ORDER BY username ASC
   LIMIT ?`,
);

/** 创建新用户（默认昵称等于用户名） */
export function createUser(username: string, passwordHash: string, easemobUserId: string): void {
  insertStmt.run(username, passwordHash, easemobUserId, username);
}

/** 按用户名精确查找用户 */
export function findUserByUsername(username: string): User | undefined {
  return findStmt.get(username) as User | undefined;
}

/** 按自增 id 查找用户（该 id 同时用作声网 RTC uid） */
export function findUserById(id: number): User | undefined {
  return findByIdStmt.get(id) as User | undefined;
}

/** 批量按 id 查找用户 */
export function findUsersByIds(ids: number[]): User[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM users WHERE id IN (${placeholders})`).all(...ids) as User[];
}

/** 更新当前用户的昵称、头像与个人签名 */
export function updateUserProfile(
  id: number,
  profile: { nickname: string; avatarUrl: string; signature: string },
): User | undefined {
  updateProfileStmt.run(profile.nickname, profile.avatarUrl, profile.signature, id);
  return findUserById(id);
}

/** 按用户名或昵称模糊搜索真实已注册用户（排除自己） */
export function searchUsers(keyword: string, excludeId: number, limit = 20): User[] {
  const pattern = `%${keyword.trim()}%`;
  return searchStmt.all(excludeId, pattern, pattern, limit) as User[];
}

// 业务侧消息举报记录表（环信 5.x 不再提供客户端举报，由 AppServer 承接）
db.exec(`
  CREATE TABLE IF NOT EXISTS message_reports (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id       TEXT NOT NULL,
    message_id        TEXT NOT NULL,
    conversation_id   TEXT NOT NULL DEFAULT '',
    conversation_type TEXT NOT NULL DEFAULT 'single',
    tag               TEXT NOT NULL,
    reason            TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

/** 消息举报记录实体 */
export interface MessageReport {
  id: number;
  reporter_id: string;
  message_id: string;
  conversation_id: string;
  conversation_type: string;
  tag: string;
  reason: string;
  created_at: string;
}

const insertReportStmt = db.prepare(
  `INSERT INTO message_reports (reporter_id, message_id, conversation_id, conversation_type, tag, reason)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
const findReportByIdStmt = db.prepare('SELECT * FROM message_reports WHERE id = ?');
const listReportsByReporterStmt = db.prepare(
  'SELECT * FROM message_reports WHERE reporter_id = ? ORDER BY id DESC LIMIT ?',
);

/** 写入一条业务侧消息举报记录 */
export function createMessageReport(input: {
  reporterId: string;
  messageId: string;
  conversationId?: string;
  conversationType?: string;
  tag: string;
  reason?: string;
}): MessageReport {
  const result = insertReportStmt.run(
    input.reporterId,
    input.messageId,
    input.conversationId ?? '',
    input.conversationType ?? 'single',
    input.tag,
    input.reason ?? '',
  );
  return findReportByIdStmt.get(result.lastInsertRowid) as MessageReport;
}

/** 查询当前登录用户提交过的消息举报记录 */
export function listMessageReportsByReporter(reporterId: string, limit = 50): MessageReport[] {
  return listReportsByReporterStmt.all(reporterId, limit) as MessageReport[];
}
