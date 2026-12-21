// server-demo SQLite 数据库访问层：维护用户表（含昵称、头像、个人签名）并提供模糊搜索与资料更新。
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new Database(config.dbPath);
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

const findByEasemobIdStmt = db.prepare('SELECT * FROM users WHERE easemob_user_id = ?');

/** 按环信 userId 查找用户 */
export function findUserByEasemobId(easemobUserId: string): User | undefined {
  return findByEasemobIdStmt.get(easemobUserId) as User | undefined;
}

/** 批量按环信 userId 查找用户 */
export function findUsersByEasemobIds(easemobUserIds: string[]): User[] {
  if (easemobUserIds.length === 0) return [];
  const placeholders = easemobUserIds.map(() => '?').join(',');
  return db
    .prepare(`SELECT * FROM users WHERE easemob_user_id IN (${placeholders})`)
    .all(...easemobUserIds) as User[];
}

/**
 * 初始化 CallKit 权威状态机与推送设备所需的全部 SQLite 表结构。
 * 支持在单元测试中传入内存数据库实例独立初始化，不污染本地数据文件。
 */
export function initCallTables(database: Database.Database): void {
  database.exec(`
    -- 通话房间主表（单聊与群聊统一建模，state_version 作为乐观锁单调递增版本号）
    CREATE TABLE IF NOT EXISTS call_sessions (
      call_id          TEXT PRIMARY KEY,
      call_type        TEXT NOT NULL,            -- 'single' | 'group'
      media_type       TEXT NOT NULL,            -- 'audio' | 'video'
      conversation_id  TEXT NOT NULL,            -- 单聊为排序后的双人键，群聊为 groupId
      channel_name     TEXT NOT NULL UNIQUE,     -- 声网 RTC 频道名
      initiator_id     TEXT NOT NULL,            -- 发起人环信 userId
      status           TEXT NOT NULL,            -- INVITING | RINGING | CONNECTED | ACTIVE | ENDED | CANCELLED | REJECTED | TIMEOUT | BUSY
      end_reason       TEXT NOT NULL DEFAULT '', -- normal | cancelled | rejected | timeout | busy | dropped | channel_destroyed | no_answer
      state_version    INTEGER NOT NULL DEFAULT 1,
      ring_deadline_at INTEGER,                  -- 1v1 振铃超时时间戳（毫秒）
      created_at       INTEGER NOT NULL,
      connected_at     INTEGER,
      ended_at         INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_call_sessions_conv_status
      ON call_sessions (conversation_id, status);
    CREATE INDEX IF NOT EXISTS idx_call_sessions_status
      ON call_sessions (status);

    -- 通话成员状态表（群聊采用二维状态机，单聊亦复用此表统一查询占线与活跃通话）
    CREATE TABLE IF NOT EXISTS call_participants (
      call_id               TEXT NOT NULL,
      user_id               TEXT NOT NULL,
      rtc_uid               INTEGER NOT NULL,
      status                TEXT NOT NULL,       -- INVITED | RINGING | JOINED | RECONNECTING | LEFT | REJECTED | TIMEOUT | DROPPED | BUSY
      device_id             TEXT NOT NULL DEFAULT '',
      ring_deadline_at      INTEGER,             -- 个人振铃超时时间戳（毫秒）
      last_heartbeat_at     INTEGER,             -- 最近一次心跳时间戳（毫秒）
      reconnect_deadline_at INTEGER,             -- 进入 RECONNECTING 后的宽限截止时间（毫秒）
      client_seq            INTEGER NOT NULL DEFAULT 0, -- 声网 NCS clientSeq 防乱序水位
      joined_at             INTEGER,
      left_at               INTEGER,
      PRIMARY KEY (call_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_call_participants_user_status
      ON call_participants (user_id, status);
    CREATE INDEX IF NOT EXISTS idx_call_participants_rtc_uid
      ON call_participants (call_id, rtc_uid);

    -- 控制接口幂等记录表（按 request_id 防止弱网重试造成重复建房或状态报错）
    CREATE TABLE IF NOT EXISTS call_idempotency (
      request_id    TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      endpoint      TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );

    -- 设备离线推送 Token 注册表（支撑 iOS VoIP PushKit / Android FCM 与厂商 / 鸿蒙 Push Kit）
    CREATE TABLE IF NOT EXISTS user_push_devices (
      user_id         TEXT NOT NULL,
      device_id       TEXT NOT NULL,
      platform        TEXT NOT NULL,             -- 'ios' | 'android' | 'harmony' | 'web' | 'desktop'
      apns_voip_token TEXT NOT NULL DEFAULT '',
      fcm_token       TEXT NOT NULL DEFAULT '',
      vendor_token    TEXT NOT NULL DEFAULT '',
      vendor_channel  TEXT NOT NULL DEFAULT '',  -- 'huawei' | 'xiaomi' | 'oppo' | 'vivo' | 'honor' | 'harmony' | ''
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (user_id, device_id)
    );

    -- 声网 NCS Webhook 通知去重表（按 notice_id 保证幂等）
    CREATE TABLE IF NOT EXISTS agora_ncs_events (
      notice_id    TEXT PRIMARY KEY,
      event_type   INTEGER NOT NULL,
      channel_name TEXT NOT NULL,
      uid          INTEGER NOT NULL DEFAULT 0,
      client_seq   INTEGER NOT NULL DEFAULT 0,
      received_at  INTEGER NOT NULL
    );
  `);
}

// 启动时在默认主库初始化 CallKit 表
initCallTables(db);
