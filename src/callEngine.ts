// server-demo CallKit 权威状态机引擎：统一管理 1v1 与群组多人通话状态流转、乐观锁、
// 声网 RTC Token 签发、环信信令与话单派发、客户端心跳/强杀宽限期回收以及声网 NCS Webhook 兜底。
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import agoraToken from 'agora-token';
import { config } from './config.js';
import { db as defaultDb, initCallTables } from './db.js';
import { sendCallRecordMessage, sendCallSignal } from './easemob.js';

const { RtcRole, RtcTokenBuilder } = agoraToken;

/** 通话类型：单聊 1v1 或群组多人 */
export type CallType = 'single' | 'group';

/** 媒体类型：语音或视频 */
export type MediaType = 'audio' | 'video';

/** 房间级状态 */
export type CallSessionStatus =
  | 'INVITING'
  | 'RINGING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ACTIVE'
  | 'ENDED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'TIMEOUT'
  | 'BUSY';

/** 成员级状态 */
export type ParticipantStatus =
  | 'INVITED'
  | 'RINGING'
  | 'JOINED'
  | 'RECONNECTING'
  | 'LEFT'
  | 'REJECTED'
  | 'TIMEOUT'
  | 'DROPPED'
  | 'BUSY';

/** 视为活跃（未结束）的房间状态集合 */
const ACTIVE_SESSION_STATUSES: ReadonlySet<CallSessionStatus> = new Set([
  'INVITING',
  'RINGING',
  'CONNECTED',
  'RECONNECTING',
  'ACTIVE',
]);

/** 视为占用通话资源（占线）的成员状态集合 */
const BUSY_PARTICIPANT_STATUSES: ReadonlySet<ParticipantStatus> = new Set([
  'INVITED',
  'RINGING',
  'JOINED',
  'RECONNECTING',
]);

/** 声网 RTC 接入凭证 */
export interface RtcCredentials {
  appId: string;
  channelName: string;
  rtcUid: number;
  rtcToken: string;
  expiresIn: number;
}

/** 对外返回的成员状态快照 */
export interface CallParticipantSnapshot {
  userId: string;
  rtcUid: number;
  status: ParticipantStatus;
  deviceId: string;
  joinedAt: number | null;
  leftAt: number | null;
  lastHeartbeatAt: number | null;
  reconnectDeadlineAt: number | null;
}

/** 对外返回的通话房间权威快照 */
export interface CallSnapshot {
  callId: string;
  callType: CallType;
  mediaType: MediaType;
  conversationId: string;
  channelName: string;
  initiatorId: string;
  status: CallSessionStatus;
  endReason: string;
  stateVersion: number;
  createdAt: number;
  connectedAt: number | null;
  endedAt: number | null;
  durationSec: number;
  participants: CallParticipantSnapshot[];
}

/** 推送设备记录 */
export interface PushDeviceRecord {
  userId: string;
  deviceId: string;
  platform: 'ios' | 'android' | 'harmony' | 'web' | 'desktop';
  apnsVoipToken: string;
  fcmToken: string;
  vendorToken: string;
  vendorChannel: string;
  updatedAt: number;
}

/** 状态变更后需要派发的外部信令事件 */
export interface CallSignalEvent {
  from: string;
  toUsers: string[];
  action: string;
  ext: Record<string, unknown>;
  push?: {
    title: string;
    content: string;
    ttlSeconds?: number;
  };
}

/** 通话结束时写入会话的话单消息事件 */
export interface CallRecordEvent {
  conversationType: 'single' | 'group';
  from: string;
  targetId: string;
  record: {
    callId: string;
    callType: CallType;
    mediaType: MediaType;
    status: CallSessionStatus;
    endReason: string;
    durationSec: number;
    summaryText: string;
  };
}

/** 引擎可控异常（携带明确 HTTP 状态码与业务错误码） */
export class CallEngineError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CallEngineError';
  }
}

/** 依赖注入配置（生产使用默认实现，单测可注入内存 DB / 虚拟时钟 / Mock 发送器） */
export interface CallEngineDeps {
  db?: Database.Database;
  now?: () => number;
  agoraAppId?: string;
  agoraAppCertificate?: string;
  agoraTokenTtl?: number;
  agoraNcsSecret?: string;
  ringTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  reconnectGraceMs?: number;
  groupMaxParticipants?: number;
  issueRtcToken?: (channelName: string, rtcUid: number) => RtcCredentials;
  dispatchSignal?: (event: CallSignalEvent) => Promise<void>;
  dispatchRecord?: (event: CallRecordEvent) => Promise<void>;
}

/** 数据库原始行类型：call_sessions */
interface SessionRow {
  call_id: string;
  call_type: CallType;
  media_type: MediaType;
  conversation_id: string;
  channel_name: string;
  initiator_id: string;
  status: CallSessionStatus;
  end_reason: string;
  state_version: number;
  ring_deadline_at: number | null;
  created_at: number;
  connected_at: number | null;
  ended_at: number | null;
}

/** 数据库原始行类型：call_participants */
interface ParticipantRow {
  call_id: string;
  user_id: string;
  rtc_uid: number;
  status: ParticipantStatus;
  device_id: string;
  ring_deadline_at: number | null;
  last_heartbeat_at: number | null;
  reconnect_deadline_at: number | null;
  client_seq: number;
  joined_at: number | null;
  left_at: number | null;
}

/** 内部待派发副作用集合 */
interface SideEffects {
  signals: CallSignalEvent[];
  records: CallRecordEvent[];
}

/** 计算单聊规范会话键（按字典序排序双人 userId） */
function makeSingleConvKey(userA: string, userB: string): string {
  return [userA, userB].sort().join(':');
}

/** 根据通话终态与时长生成统一中文话单摘要 */
function buildCallSummaryText(
  callType: CallType,
  mediaType: MediaType,
  status: CallSessionStatus,
  endReason: string,
  durationSec: number,
): string {
  const mediaLabel = mediaType === 'video' ? '视频通话' : '语音通话';
  if (callType === 'group') {
    if (durationSec > 0) {
      const mm = String(Math.floor(durationSec / 60)).padStart(2, '0');
      const ss = String(durationSec % 60).padStart(2, '0');
      return `群${mediaLabel}已结束 ${mm}:${ss}`;
    }
    return `群${mediaLabel}已结束`;
  }
  if (status === 'CANCELLED') return '已取消';
  if (status === 'REJECTED') return '对方已拒绝';
  if (status === 'BUSY') return '对方忙线中';
  if (status === 'TIMEOUT') return '对方无应答';
  if (durationSec > 0) {
    const mm = String(Math.floor(durationSec / 60)).padStart(2, '0');
    const ss = String(durationSec % 60).padStart(2, '0');
    return `${mediaLabel} ${mm}:${ss}`;
  }
  return endReason === 'dropped' ? '通话异常中断' : `${mediaLabel}已结束`;
}

/** 为未在本地 users 表注册的环信 userId 生成确定性 31 位正整数 RTC UID */
function hashUserIdToRtcUid(userId: string): number {
  const digest = crypto.createHash('sha256').update(userId).digest();
  const num = digest.readUInt32BE(0) & 0x7fffffff;
  return num < 100_000 ? num + 100_000 : num;
}

/**
 * 创建 CallKit 权威状态机引擎实例。
 */
export function createCallEngine(deps: CallEngineDeps = {}) {
  const database = deps.db ?? defaultDb;
  // 确保传入的任何数据库（包括单测内存库）均已初始化全部 CallKit 表
  initCallTables(database);

  const now = deps.now ?? (() => Date.now());
  const agoraAppId = deps.agoraAppId ?? config.agoraAppId;
  const agoraAppCertificate = deps.agoraAppCertificate ?? config.agoraAppCertificate;
  const agoraTokenTtl = deps.agoraTokenTtl ?? config.agoraTokenTtl;
  const agoraNcsSecret = deps.agoraNcsSecret ?? config.agoraNcsSecret;
  const ringTimeoutMs = deps.ringTimeoutMs ?? config.callRingTimeoutMs;
  const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? config.callHeartbeatTimeoutMs;
  const reconnectGraceMs = deps.reconnectGraceMs ?? config.callReconnectGraceMs;
  const groupMaxParticipants = deps.groupMaxParticipants ?? config.callGroupMaxParticipants;

  /** 默认声网 Token 签发器 */
  const issueRtcToken: (channelName: string, rtcUid: number) => RtcCredentials =
    deps.issueRtcToken ??
    ((channelName, rtcUid) => {
      const rtcToken = RtcTokenBuilder.buildTokenWithUid(
        agoraAppId,
        agoraAppCertificate,
        channelName,
        rtcUid,
        RtcRole.PUBLISHER,
        agoraTokenTtl,
        agoraTokenTtl,
      );
      return {
        appId: agoraAppId,
        channelName,
        rtcUid,
        rtcToken,
        expiresIn: agoraTokenTtl,
      };
    });

  /** 默认环信穿透信令派发器（异常记录日志但不中断 HTTP 状态机响应） */
  const dispatchSignal: (event: CallSignalEvent) => Promise<void> =
    deps.dispatchSignal ??
    (async (event) => {
      try {
        await sendCallSignal(event);
      } catch (err) {
        console.error('[callkit-signal-error]', event.action, event.toUsers, err);
      }
    });

  /** 默认环信通话话单派发器 */
  const dispatchRecord: (event: CallRecordEvent) => Promise<void> =
    deps.dispatchRecord ??
    (async (event) => {
      try {
        await sendCallRecordMessage(event);
      } catch (err) {
        console.error('[callkit-record-error]', event.targetId, err);
      }
    });

  /** 统一派发事务外副作用 */
  async function flushEffects(effects: SideEffects): Promise<void> {
    for (const sig of effects.signals) {
      await dispatchSignal(sig);
    }
    for (const rec of effects.records) {
      await dispatchRecord(rec);
    }
  }

  /** 为环信 userId 解析声网唯一整型 rtcUid（优先复用 users.id，否则确定性哈希） */
  function resolveRtcUid(userId: string): number {
    try {
      const row = database
        .prepare('SELECT id FROM users WHERE easemob_user_id = ?')
        .get(userId) as { id: number } | undefined;
      if (row && row.id > 0) return row.id;
    } catch {
      // 单测内存库若未建 users 表，直接回退确定性哈希
    }
    return hashUserIdToRtcUid(userId);
  }

  /** 读取通话主表行 */
  function getSessionRow(callId: string): SessionRow | undefined {
    return database.prepare('SELECT * FROM call_sessions WHERE call_id = ?').get(callId) as
      | SessionRow
      | undefined;
  }

  /** 读取通话全部成员行 */
  function getParticipantRows(callId: string): ParticipantRow[] {
    return database
      .prepare('SELECT * FROM call_participants WHERE call_id = ? ORDER BY rowid ASC')
      .all(callId) as ParticipantRow[];
  }

  /** 构造对外返回的权威通话快照 */
  function buildSnapshot(session: SessionRow, participants: ParticipantRow[]): CallSnapshot {
    const endTs = session.ended_at ?? (session.connected_at ? now() : null);
    const durationSec =
      session.connected_at && endTs && endTs >= session.connected_at
        ? Math.floor((endTs - session.connected_at) / 1000)
        : 0;
    return {
      callId: session.call_id,
      callType: session.call_type,
      mediaType: session.media_type,
      conversationId: session.conversation_id,
      channelName: session.channel_name,
      initiatorId: session.initiator_id,
      status: session.status,
      endReason: session.end_reason,
      stateVersion: session.state_version,
      createdAt: session.created_at,
      connectedAt: session.connected_at,
      endedAt: session.ended_at,
      durationSec,
      participants: participants.map((p) => ({
        userId: p.user_id,
        rtcUid: p.rtc_uid,
        status: p.status,
        deviceId: p.device_id,
        joinedAt: p.joined_at,
        leftAt: p.left_at,
        lastHeartbeatAt: p.last_heartbeat_at,
        reconnectDeadlineAt: p.reconnect_deadline_at,
      })),
    };
  }

  /** 检查某个用户当前是否正处于任一活跃通话中 */
  function findUserActiveCallId(userId: string, excludeCallId?: string): string | null {
    const rows = database
      .prepare(
        `SELECT p.call_id, s.status AS session_status
         FROM call_participants p
         JOIN call_sessions s ON s.call_id = p.call_id
         WHERE p.user_id = ?
           AND p.status IN ('INVITED', 'RINGING', 'JOINED', 'RECONNECTING')
           AND s.status IN ('INVITING', 'RINGING', 'CONNECTED', 'RECONNECTING', 'ACTIVE')`,
      )
      .all(userId) as Array<{ call_id: string; session_status: CallSessionStatus }>;
    for (const r of rows) {
      if (excludeCallId && r.call_id === excludeCallId) continue;
      return r.call_id;
    }
    return null;
  }

  /** 检查并读取幂等缓存结果 */
  function readIdempotent<T>(requestId: string | undefined, userId: string, endpoint: string): T | null {
    if (!requestId) return null;
    const row = database
      .prepare(
        'SELECT response_json FROM call_idempotency WHERE request_id = ? AND user_id = ? AND endpoint = ?',
      )
      .get(requestId, userId, endpoint) as { response_json: string } | undefined;
    return row ? (JSON.parse(row.response_json) as T) : null;
  }

  /** 写入幂等缓存结果 */
  function saveIdempotent(
    requestId: string | undefined,
    userId: string,
    endpoint: string,
    response: unknown,
  ): void {
    if (!requestId) return;
    database
      .prepare(
        `INSERT OR REPLACE INTO call_idempotency (request_id, user_id, endpoint, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(requestId, userId, endpoint, JSON.stringify(response), now());
  }

  /** 递增房间 state_version 并更新主表字段 */
  function bumpSession(
    callId: string,
    updates: {
      status?: CallSessionStatus;
      endReason?: string;
      connectedAt?: number | null;
      endedAt?: number | null;
      ringDeadlineAt?: number | null;
    },
  ): SessionRow {
    const current = getSessionRow(callId)!;
    const nextVersion = current.state_version + 1;
    const nextStatus = updates.status ?? current.status;
    const nextEndReason = updates.endReason ?? current.end_reason;
    const nextConnectedAt =
      updates.connectedAt !== undefined ? updates.connectedAt : current.connected_at;
    const nextEndedAt = updates.endedAt !== undefined ? updates.endedAt : current.ended_at;
    const nextRingDeadline =
      updates.ringDeadlineAt !== undefined ? updates.ringDeadlineAt : current.ring_deadline_at;

    database
      .prepare(
        `UPDATE call_sessions
         SET status = ?, end_reason = ?, state_version = ?,
             connected_at = ?, ended_at = ?, ring_deadline_at = ?
         WHERE call_id = ? AND state_version = ?`,
      )
      .run(
        nextStatus,
        nextEndReason,
        nextVersion,
        nextConnectedAt,
        nextEndedAt,
        nextRingDeadline,
        callId,
        current.state_version,
      );
    return getSessionRow(callId)!;
  }

  /** 构造并追加一条结束话单事件 */
  function pushRecordEffect(
    effects: SideEffects,
    session: SessionRow,
    participants: ParticipantRow[],
  ): void {
    const snap = buildSnapshot(session, participants);
    const summaryText = buildCallSummaryText(
      snap.callType,
      snap.mediaType,
      snap.status,
      snap.endReason,
      snap.durationSec,
    );
    if (snap.callType === 'group') {
      effects.records.push({
        conversationType: 'group',
        from: snap.initiatorId,
        targetId: snap.conversationId,
        record: {
          callId: snap.callId,
          callType: 'group',
          mediaType: snap.mediaType,
          status: snap.status,
          endReason: snap.endReason,
          durationSec: snap.durationSec,
          summaryText,
        },
      });
    } else {
      const peer = participants.find((p) => p.user_id !== snap.initiatorId);
      if (peer) {
        effects.records.push({
          conversationType: 'single',
          from: snap.initiatorId,
          targetId: peer.user_id,
          record: {
            callId: snap.callId,
            callType: 'single',
            mediaType: snap.mediaType,
            status: snap.status,
            endReason: snap.endReason,
            durationSec: snap.durationSec,
            summaryText,
          },
        });
      }
    }
  }

  /**
   * 群通话自动回收检查：
   * - 当房间内已无任何 JOINED/RECONNECTING 且无 INVITED/RINGING 成员时回收；
   * - 或当房间内仅剩 1 名在房成员、且不存在待接听（INVITED/RINGING）成员时，自动结束孤单房间。
   */
  function maybeRecycleGroupSession(
    callId: string,
    endReason: string,
    effects: SideEffects,
  ): SessionRow {
    const session = getSessionRow(callId)!;
    if (session.call_type !== 'group' || !ACTIVE_SESSION_STATUSES.has(session.status)) {
      return session;
    }
    const participants = getParticipantRows(callId);
    const inRoom = participants.filter(
      (p) => p.status === 'JOINED' || p.status === 'RECONNECTING',
    );
    const pending = participants.filter((p) => p.status === 'INVITED' || p.status === 'RINGING');

    const shouldEnd =
      (inRoom.length === 0 && pending.length === 0) ||
      (inRoom.length <= 1 && pending.length === 0);

    if (!shouldEnd) return session;

    const ts = now();
    // 若还剩最后 1 名孤单成员，一并标记为 LEFT
    if (inRoom.length === 1) {
      database
        .prepare(
          `UPDATE call_participants
           SET status = 'LEFT', left_at = ?, reconnect_deadline_at = NULL
           WHERE call_id = ? AND user_id = ?`,
        )
        .run(ts, callId, inRoom[0].user_id);
    }

    const updated = bumpSession(callId, {
      status: 'ENDED',
      endReason,
      endedAt: ts,
    });
    const finalParticipants = getParticipantRows(callId);
    const notifyUsers = finalParticipants.map((p) => p.user_id);

    effects.signals.push({
      from: updated.initiator_id,
      toUsers: notifyUsers,
      action: 'emkit.call.ended',
      ext: {
        callId: updated.call_id,
        callType: updated.call_type,
        conversationId: updated.conversation_id,
        status: updated.status,
        endReason: updated.end_reason,
        stateVersion: updated.state_version,
        cancelPush: true,
        serverTimestamp: ts,
      },
    });
    pushRecordEffect(effects, updated, finalParticipants);
    return updated;
  }

  // ==================== 1. 发起通话（1v1 / 群组） ====================

  async function invite(input: {
    initiatorId: string;
    callType: CallType;
    mediaType: MediaType;
    calleeId?: string;
    groupId?: string;
    invitees?: string[];
    deviceId?: string;
    requestId?: string;
  }): Promise<{
    busy?: boolean;
    call: CallSnapshot;
    rtc?: RtcCredentials;
  }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{
        busy?: boolean;
        call: CallSnapshot;
        rtc?: RtcCredentials;
      }>(input.requestId, input.initiatorId, 'invite');
      if (cached) return cached;

      const ts = now();
      const callerBusyCall = findUserActiveCallId(input.initiatorId);
      if (callerBusyCall) {
        throw new CallEngineError(409, 'CALLER_BUSY', '当前已有进行中的通话', {
          activeCallId: callerBusyCall,
        });
      }

      const callId = `call_${crypto.randomBytes(8).toString('hex')}`;
      const channelName = `emkit_${callId}`;
      const initiatorUid = resolveRtcUid(input.initiatorId);

      if (input.callType === 'single') {
        const calleeId = input.calleeId?.trim();
        if (!calleeId || calleeId === input.initiatorId) {
          throw new CallEngineError(400, 'INVALID_CALLEE', '单聊必须指定有效的对端用户');
        }
        const convId = makeSingleConvKey(input.initiatorId, calleeId);
        const calleeBusyCall = findUserActiveCallId(calleeId);

        // 被叫占线：直接创建 BUSY 终态记录并写话单，不占频道、不签发 Token
        if (calleeBusyCall) {
          database
            .prepare(
              `INSERT INTO call_sessions
                (call_id, call_type, media_type, conversation_id, channel_name, initiator_id,
                 status, end_reason, state_version, created_at, ended_at)
               VALUES (?, 'single', ?, ?, ?, ?, 'BUSY', 'busy', 1, ?, ?)`,
            )
            .run(callId, input.mediaType, convId, channelName, input.initiatorId, ts, ts);

          database
            .prepare(
              `INSERT INTO call_participants (call_id, user_id, rtc_uid, status, device_id, left_at)
               VALUES (?, ?, ?, 'LEFT', ?, ?), (?, ?, ?, 'BUSY', '', ?)`,
            )
            .run(
              callId,
              input.initiatorId,
              initiatorUid,
              input.deviceId ?? '',
              ts,
              callId,
              calleeId,
              resolveRtcUid(calleeId),
              ts,
            );

          const session = getSessionRow(callId)!;
          const participants = getParticipantRows(callId);
          pushRecordEffect(effects, session, participants);
          const payload = { busy: true, call: buildSnapshot(session, participants) };
          saveIdempotent(input.requestId, input.initiatorId, 'invite', payload);
          return payload;
        }

        const ringDeadline = ts + ringTimeoutMs;
        database
          .prepare(
            `INSERT INTO call_sessions
              (call_id, call_type, media_type, conversation_id, channel_name, initiator_id,
               status, end_reason, state_version, ring_deadline_at, created_at)
             VALUES (?, 'single', ?, ?, ?, ?, 'INVITING', '', 1, ?, ?)`,
          )
          .run(callId, input.mediaType, convId, channelName, input.initiatorId, ringDeadline, ts);

        database
          .prepare(
            `INSERT INTO call_participants
              (call_id, user_id, rtc_uid, status, device_id, last_heartbeat_at, joined_at)
             VALUES (?, ?, ?, 'JOINED', ?, ?, ?)`,
          )
          .run(callId, input.initiatorId, initiatorUid, input.deviceId ?? '', ts, ts);

        database
          .prepare(
            `INSERT INTO call_participants
              (call_id, user_id, rtc_uid, status, device_id, ring_deadline_at)
             VALUES (?, ?, ?, 'INVITED', '', ?)`,
          )
          .run(callId, calleeId, resolveRtcUid(calleeId), ringDeadline);

        const session = getSessionRow(callId)!;
        const participants = getParticipantRows(callId);
        const rtc = issueRtcToken(channelName, initiatorUid);
        const mediaLabel = input.mediaType === 'video' ? '视频通话' : '语音通话';

        effects.signals.push({
          from: input.initiatorId,
          toUsers: [calleeId],
          action: 'emkit.call.invite',
          ext: {
            callId,
            callType: 'single',
            mediaType: input.mediaType,
            channelName,
            initiatorId: input.initiatorId,
            status: 'INVITING',
            stateVersion: 1,
            ringDeadlineAt: ringDeadline,
            serverTimestamp: ts,
          },
          push: {
            title: `收到${mediaLabel}邀请`,
            content: `${input.initiatorId} 邀请你进行${mediaLabel}`,
            ttlSeconds: Math.ceil(ringTimeoutMs / 1000),
          },
        });

        const payload = { call: buildSnapshot(session, participants), rtc };
        saveIdempotent(input.requestId, input.initiatorId, 'invite', payload);
        return payload;
      }

      // ===== 群组多人通话 =====
      const groupId = input.groupId?.trim();
      if (!groupId) {
        throw new CallEngineError(400, 'INVALID_GROUP', '群通话必须指定 groupId');
      }
      const uniqueInvitees = Array.from(
        new Set((input.invitees ?? []).map((u) => u.trim()).filter((u) => u && u !== input.initiatorId)),
      );
      if (uniqueInvitees.length === 0) {
        throw new CallEngineError(400, 'INVALID_INVITEES', '群通话至少需要邀请 1 名其他成员');
      }
      if (uniqueInvitees.length + 1 > groupMaxParticipants) {
        throw new CallEngineError(
          400,
          'GROUP_CALL_FULL',
          `群通话人数超出上限（最多 ${groupMaxParticipants} 人）`,
        );
      }

      // 单群单房互斥检查
      const existingGroupCall = database
        .prepare(
          `SELECT call_id FROM call_sessions
           WHERE call_type = 'group' AND conversation_id = ? AND status = 'ACTIVE'`,
        )
        .get(groupId) as { call_id: string } | undefined;
      if (existingGroupCall) {
        throw new CallEngineError(409, 'GROUP_CALL_ALREADY_ACTIVE', '当前群已有进行中的通话', {
          activeCallId: existingGroupCall.call_id,
        });
      }

      const ringDeadline = ts + ringTimeoutMs;
      database
        .prepare(
          `INSERT INTO call_sessions
            (call_id, call_type, media_type, conversation_id, channel_name, initiator_id,
             status, end_reason, state_version, created_at)
           VALUES (?, 'group', ?, ?, ?, ?, 'ACTIVE', '', 1, ?)`,
        )
        .run(callId, input.mediaType, groupId, channelName, input.initiatorId, ts);

      // 发起人直接进入房间
      database
        .prepare(
          `INSERT INTO call_participants
            (call_id, user_id, rtc_uid, status, device_id, last_heartbeat_at, joined_at)
           VALUES (?, ?, ?, 'JOINED', ?, ?, ?)`,
        )
        .run(callId, input.initiatorId, initiatorUid, input.deviceId ?? '', ts, ts);

      const invitedAvailable: string[] = [];
      for (const uid of uniqueInvitees) {
        const busyCallId = findUserActiveCallId(uid);
        const pStatus: ParticipantStatus = busyCallId ? 'BUSY' : 'INVITED';
        database
          .prepare(
            `INSERT INTO call_participants
              (call_id, user_id, rtc_uid, status, device_id, ring_deadline_at)
             VALUES (?, ?, ?, ?, '', ?)`,
          )
          .run(callId, uid, resolveRtcUid(uid), pStatus, busyCallId ? null : ringDeadline);
        if (!busyCallId) invitedAvailable.push(uid);
      }

      // 若全部被邀请者均占线，则直接回收房间并提示无空闲成员
      if (invitedAvailable.length === 0) {
        maybeRecycleGroupSession(callId, 'busy', effects);
        const session = getSessionRow(callId)!;
        const participants = getParticipantRows(callId);
        const payload = { busy: true, call: buildSnapshot(session, participants) };
        saveIdempotent(input.requestId, input.initiatorId, 'invite', payload);
        return payload;
      }

      const session = getSessionRow(callId)!;
      const participants = getParticipantRows(callId);
      const rtc = issueRtcToken(channelName, initiatorUid);
      const mediaLabel = input.mediaType === 'video' ? '视频通话' : '语音通话';

      effects.signals.push({
        from: input.initiatorId,
        toUsers: invitedAvailable,
        action: 'emkit.call.invite',
        ext: {
          callId,
          callType: 'group',
          mediaType: input.mediaType,
          groupId,
          channelName,
          initiatorId: input.initiatorId,
          status: 'ACTIVE',
          stateVersion: 1,
          ringDeadlineAt: ringDeadline,
          serverTimestamp: ts,
        },
        push: {
          title: `群${mediaLabel}邀请`,
          content: `${input.initiatorId} 邀请你加入群${mediaLabel}`,
          ttlSeconds: Math.ceil(ringTimeoutMs / 1000),
        },
      });

      const payload = { call: buildSnapshot(session, participants), rtc };
      saveIdempotent(input.requestId, input.initiatorId, 'invite', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 2. 被叫上报已振铃 ====================

  async function ring(input: {
    callId: string;
    userId: string;
    deviceId?: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot }>(input.requestId, input.userId, 'ring');
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
        throw new CallEngineError(409, 'CALL_ALREADY_ENDED', '通话已结束', {
          status: session.status,
        });
      }

      const participants = getParticipantRows(input.callId);
      const me = participants.find((p) => p.user_id === input.userId);
      if (!me) throw new CallEngineError(403, 'NOT_PARTICIPANT', '你不是该通话成员');

      if (me.status === 'INVITED') {
        database
          .prepare(
            `UPDATE call_participants SET status = 'RINGING', device_id = ?
             WHERE call_id = ? AND user_id = ?`,
          )
          .run(input.deviceId ?? me.device_id, input.callId, input.userId);
      }

      const nextSession =
        session.call_type === 'single' && session.status === 'INVITING'
          ? bumpSession(input.callId, { status: 'RINGING' })
          : bumpSession(input.callId, {});

      const updatedParticipants = getParticipantRows(input.callId);
      const notifyUsers = updatedParticipants
        .filter((p) => p.user_id !== input.userId && p.status === 'JOINED')
        .map((p) => p.user_id);

      effects.signals.push({
        from: input.userId,
        toUsers: notifyUsers,
        action: 'emkit.call.ringing',
        ext: {
          callId: nextSession.call_id,
          userId: input.userId,
          status: nextSession.status,
          stateVersion: nextSession.state_version,
          serverTimestamp: now(),
        },
      });

      const payload = { call: buildSnapshot(nextSession, updatedParticipants) };
      saveIdempotent(input.requestId, input.userId, 'ring', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 3. 接听通话（乐观锁裁决 + 多端停铃 + 签发声网 Token） ====================

  async function accept(input: {
    callId: string;
    userId: string;
    deviceId?: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot; rtc: RtcCredentials }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot; rtc: RtcCredentials }>(
        input.requestId,
        input.userId,
        'accept',
      );
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
        throw new CallEngineError(409, 'CALL_ALREADY_ENDED', '通话已取消或已结束', {
          status: session.status,
        });
      }

      const participants = getParticipantRows(input.callId);
      const me = participants.find((p) => p.user_id === input.userId);
      if (!me) throw new CallEngineError(403, 'NOT_PARTICIPANT', '你不是该通话成员');
      if (me.status !== 'INVITED' && me.status !== 'RINGING') {
        throw new CallEngineError(409, 'INVALID_PARTICIPANT_STATE', `当前状态(${me.status})不可接听`);
      }

      const ts = now();
      database
        .prepare(
          `UPDATE call_participants
           SET status = 'JOINED', device_id = ?, ring_deadline_at = NULL,
               last_heartbeat_at = ?, reconnect_deadline_at = NULL, joined_at = ?
           WHERE call_id = ? AND user_id = ?`,
        )
        .run(input.deviceId ?? '', ts, ts, input.callId, input.userId);

      const nextSession = bumpSession(input.callId, {
        status: session.call_type === 'single' ? 'CONNECTED' : 'ACTIVE',
        connectedAt: session.connected_at ?? ts,
        ringDeadlineAt: null,
      });

      const updatedParticipants = getParticipantRows(input.callId);
      const rtc = issueRtcToken(nextSession.channel_name, me.rtc_uid);

      // 通知房间内其他在房成员
      const otherUsers = updatedParticipants
        .filter((p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status))
        .map((p) => p.user_id);
      if (otherUsers.length > 0) {
        effects.signals.push({
          from: input.userId,
          toUsers: otherUsers,
          action: 'emkit.call.accepted',
          ext: {
            callId: nextSession.call_id,
            userId: input.userId,
            rtcUid: me.rtc_uid,
            status: nextSession.status,
            stateVersion: nextSession.state_version,
            serverTimestamp: ts,
          },
        });
      }

      // 通知同账号其他已登录设备立即停铃（多端协同）
      effects.signals.push({
        from: input.userId,
        toUsers: [input.userId],
        action: 'emkit.call.handled_on_other_device',
        ext: {
          callId: nextSession.call_id,
          handledAction: 'accept',
          handledByDeviceId: input.deviceId ?? '',
          stateVersion: nextSession.state_version,
          cancelPush: true,
          serverTimestamp: ts,
        },
      });

      const payload = { call: buildSnapshot(nextSession, updatedParticipants), rtc };
      saveIdempotent(input.requestId, input.userId, 'accept', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 4. 拒绝通话 ====================

  async function reject(input: {
    callId: string;
    userId: string;
    deviceId?: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot }>(input.requestId, input.userId, 'reject');
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
        throw new CallEngineError(409, 'CALL_ALREADY_ENDED', '通话已结束', {
          status: session.status,
        });
      }

      const participants = getParticipantRows(input.callId);
      const me = participants.find((p) => p.user_id === input.userId);
      if (!me) throw new CallEngineError(403, 'NOT_PARTICIPANT', '你不是该通话成员');
      if (me.status !== 'INVITED' && me.status !== 'RINGING') {
        throw new CallEngineError(409, 'INVALID_PARTICIPANT_STATE', `当前状态(${me.status})不可拒绝`);
      }

      const ts = now();
      database
        .prepare(
          `UPDATE call_participants
           SET status = 'REJECTED', ring_deadline_at = NULL, left_at = ?
           WHERE call_id = ? AND user_id = ?`,
        )
        .run(ts, input.callId, input.userId);

      // 通知同账号其他设备停铃
      effects.signals.push({
        from: input.userId,
        toUsers: [input.userId],
        action: 'emkit.call.handled_on_other_device',
        ext: {
          callId: input.callId,
          handledAction: 'reject',
          handledByDeviceId: input.deviceId ?? '',
          cancelPush: true,
          serverTimestamp: ts,
        },
      });

      if (session.call_type === 'single') {
        const nextSession = bumpSession(input.callId, {
          status: 'REJECTED',
          endReason: 'rejected',
          endedAt: ts,
          ringDeadlineAt: null,
        });
        const updatedParticipants = getParticipantRows(input.callId);
        effects.signals.push({
          from: input.userId,
          toUsers: [session.initiator_id],
          action: 'emkit.call.rejected',
          ext: {
            callId: nextSession.call_id,
            userId: input.userId,
            status: nextSession.status,
            stateVersion: nextSession.state_version,
            serverTimestamp: ts,
          },
        });
        pushRecordEffect(effects, nextSession, updatedParticipants);
        const payload = { call: buildSnapshot(nextSession, updatedParticipants) };
        saveIdempotent(input.requestId, input.userId, 'reject', payload);
        return payload;
      }

      // 群聊拒绝：仅通知房间内其他人，再判断是否触发房间回收
      const nextSession = bumpSession(input.callId, {});
      const updatedParticipants = getParticipantRows(input.callId);
      const notifyUsers = updatedParticipants
        .filter((p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status))
        .map((p) => p.user_id);
      if (notifyUsers.length > 0) {
        effects.signals.push({
          from: input.userId,
          toUsers: notifyUsers,
          action: 'emkit.call.participant_rejected',
          ext: {
            callId: nextSession.call_id,
            userId: input.userId,
            stateVersion: nextSession.state_version,
            serverTimestamp: ts,
          },
        });
      }

      const finalSession = maybeRecycleGroupSession(input.callId, 'no_answer', effects);
      const payload = { call: buildSnapshot(finalSession, getParticipantRows(input.callId)) };
      saveIdempotent(input.requestId, input.userId, 'reject', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 5. 主叫取消呼叫（1v1 接通前） ====================

  async function cancel(input: {
    callId: string;
    userId: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot }>(input.requestId, input.userId, 'cancel');
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (session.call_type !== 'single') {
        throw new CallEngineError(400, 'USE_HANGUP_FOR_GROUP', '群通话请调用 hangup 离开');
      }
      if (session.initiator_id !== input.userId) {
        throw new CallEngineError(403, 'ONLY_INITIATOR_CAN_CANCEL', '仅主叫可以取消呼叫');
      }
      if (session.status !== 'INVITING' && session.status !== 'RINGING') {
        throw new CallEngineError(409, 'CANNOT_CANCEL', `当前状态(${session.status})无法取消`, {
          status: session.status,
        });
      }

      const ts = now();
      database
        .prepare(
          `UPDATE call_participants
           SET status = 'LEFT', ring_deadline_at = NULL, left_at = ?
           WHERE call_id = ?`,
        )
        .run(ts, input.callId);

      const nextSession = bumpSession(input.callId, {
        status: 'CANCELLED',
        endReason: 'cancelled',
        endedAt: ts,
        ringDeadlineAt: null,
      });
      const updatedParticipants = getParticipantRows(input.callId);
      const peers = updatedParticipants
        .filter((p) => p.user_id !== input.userId)
        .map((p) => p.user_id);

      effects.signals.push({
        from: input.userId,
        toUsers: peers,
        action: 'emkit.call.cancelled',
        ext: {
          callId: nextSession.call_id,
          status: nextSession.status,
          stateVersion: nextSession.state_version,
          cancelPush: true,
          serverTimestamp: ts,
        },
      });
      pushRecordEffect(effects, nextSession, updatedParticipants);

      const payload = { call: buildSnapshot(nextSession, updatedParticipants) };
      saveIdempotent(input.requestId, input.userId, 'cancel', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 6. 挂断 / 离开群通话 ====================

  async function hangup(input: {
    callId: string;
    userId: string;
    reason?: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot }>(input.requestId, input.userId, 'hangup');
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');

      const participants = getParticipantRows(input.callId);
      const me = participants.find((p) => p.user_id === input.userId);
      if (!me) throw new CallEngineError(403, 'NOT_PARTICIPANT', '你不是该通话成员');

      // 若房间已终态，幂等返回当前快照
      if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
        const payload = { call: buildSnapshot(session, participants) };
        saveIdempotent(input.requestId, input.userId, 'hangup', payload);
        return payload;
      }

      const ts = now();

      if (session.call_type === 'single') {
        const isBeforeConnect = session.status === 'INVITING' || session.status === 'RINGING';
        const nextStatus: CallSessionStatus = isBeforeConnect ? 'CANCELLED' : 'ENDED';
        const endReason = input.reason ?? (isBeforeConnect ? 'cancelled' : 'normal');

        database
          .prepare(
            `UPDATE call_participants
             SET status = 'LEFT', ring_deadline_at = NULL, reconnect_deadline_at = NULL, left_at = ?
             WHERE call_id = ?`,
          )
          .run(ts, input.callId);

        const nextSession = bumpSession(input.callId, {
          status: nextStatus,
          endReason,
          endedAt: ts,
          ringDeadlineAt: null,
        });
        const updatedParticipants = getParticipantRows(input.callId);
        const peers = updatedParticipants
          .filter((p) => p.user_id !== input.userId)
          .map((p) => p.user_id);

        effects.signals.push({
          from: input.userId,
          toUsers: peers,
          action: nextStatus === 'CANCELLED' ? 'emkit.call.cancelled' : 'emkit.call.ended',
          ext: {
            callId: nextSession.call_id,
            status: nextSession.status,
            endReason: nextSession.end_reason,
            stateVersion: nextSession.state_version,
            cancelPush: true,
            serverTimestamp: ts,
          },
        });
        pushRecordEffect(effects, nextSession, updatedParticipants);

        const payload = { call: buildSnapshot(nextSession, updatedParticipants) };
        saveIdempotent(input.requestId, input.userId, 'hangup', payload);
        return payload;
      }

      // 群通话：仅把自己标记为 LEFT，不影响其他在房成员
      database
        .prepare(
          `UPDATE call_participants
           SET status = 'LEFT', ring_deadline_at = NULL, reconnect_deadline_at = NULL, left_at = ?
           WHERE call_id = ? AND user_id = ?`,
        )
        .run(ts, input.callId, input.userId);

      const nextSession = bumpSession(input.callId, {});
      const updatedParticipants = getParticipantRows(input.callId);
      const notifyUsers = updatedParticipants
        .filter((p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status))
        .map((p) => p.user_id);

      if (notifyUsers.length > 0) {
        effects.signals.push({
          from: input.userId,
          toUsers: notifyUsers,
          action: 'emkit.call.participant_left',
          ext: {
            callId: nextSession.call_id,
            userId: input.userId,
            stateVersion: nextSession.state_version,
            serverTimestamp: ts,
          },
        });
      }

      const finalSession = maybeRecycleGroupSession(input.callId, 'normal', effects);
      const payload = { call: buildSnapshot(finalSession, getParticipantRows(input.callId)) };
      saveIdempotent(input.requestId, input.userId, 'hangup', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 7. 群成员从群横幅主动加入群通话 ====================

  async function joinGroupCall(input: {
    callId: string;
    userId: string;
    deviceId?: string;
    requestId?: string;
  }): Promise<{ call: CallSnapshot; rtc: RtcCredentials }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{ call: CallSnapshot; rtc: RtcCredentials }>(
        input.requestId,
        input.userId,
        'join',
      );
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (session.call_type !== 'group' || session.status !== 'ACTIVE') {
        throw new CallEngineError(409, 'CALL_NOT_JOINABLE', '当前通话不可主动加入');
      }

      const otherBusy = findUserActiveCallId(input.userId, input.callId);
      if (otherBusy) {
        throw new CallEngineError(409, 'USER_BUSY', '你正在另一通通话中', {
          activeCallId: otherBusy,
        });
      }

      const participants = getParticipantRows(input.callId);
      const activeCount = participants.filter(
        (p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status),
      ).length;
      if (activeCount + 1 > groupMaxParticipants) {
        throw new CallEngineError(409, 'GROUP_CALL_FULL', '群通话人数已满');
      }

      const ts = now();
      const existing = participants.find((p) => p.user_id === input.userId);
      const rtcUid = existing ? existing.rtc_uid : resolveRtcUid(input.userId);

      if (existing) {
        database
          .prepare(
            `UPDATE call_participants
             SET status = 'JOINED', device_id = ?, ring_deadline_at = NULL,
                 last_heartbeat_at = ?, reconnect_deadline_at = NULL,
                 joined_at = COALESCE(joined_at, ?), left_at = NULL
             WHERE call_id = ? AND user_id = ?`,
          )
          .run(input.deviceId ?? '', ts, ts, input.callId, input.userId);
      } else {
        database
          .prepare(
            `INSERT INTO call_participants
              (call_id, user_id, rtc_uid, status, device_id, last_heartbeat_at, joined_at)
             VALUES (?, ?, ?, 'JOINED', ?, ?, ?)`,
          )
          .run(input.callId, input.userId, rtcUid, input.deviceId ?? '', ts, ts);
      }

      const nextSession = bumpSession(input.callId, {
        connectedAt: session.connected_at ?? ts,
      });
      const updatedParticipants = getParticipantRows(input.callId);
      const rtc = issueRtcToken(nextSession.channel_name, rtcUid);

      const notifyUsers = updatedParticipants
        .filter((p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status))
        .map((p) => p.user_id);
      if (notifyUsers.length > 0) {
        effects.signals.push({
          from: input.userId,
          toUsers: notifyUsers,
          action: 'emkit.call.participant_joined',
          ext: {
            callId: nextSession.call_id,
            userId: input.userId,
            rtcUid,
            stateVersion: nextSession.state_version,
            serverTimestamp: ts,
          },
        });
      }

      const payload = { call: buildSnapshot(nextSession, updatedParticipants), rtc };
      saveIdempotent(input.requestId, input.userId, 'join', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 8. 群通话中途继续拉人 ====================

  async function inviteMore(input: {
    callId: string;
    inviterId: string;
    invitees: string[];
    requestId?: string;
  }): Promise<{ call: CallSnapshot; invited: string[]; busyUsers: string[] }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const cached = readIdempotent<{
        call: CallSnapshot;
        invited: string[];
        busyUsers: string[];
      }>(input.requestId, input.inviterId, 'invite-more');
      if (cached) return cached;

      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (session.call_type !== 'group' || session.status !== 'ACTIVE') {
        throw new CallEngineError(409, 'CALL_NOT_ACTIVE', '当前群通话已结束');
      }

      const participants = getParticipantRows(input.callId);
      const inviter = participants.find((p) => p.user_id === input.inviterId);
      if (!inviter || inviter.status !== 'JOINED') {
        throw new CallEngineError(403, 'NOT_IN_CALL', '仅在房成员可继续邀请他人');
      }

      const activeCount = participants.filter((p) => BUSY_PARTICIPANT_STATUSES.has(p.status)).length;
      const targets = Array.from(
        new Set(input.invitees.map((u) => u.trim()).filter((u) => u && u !== input.inviterId)),
      );
      if (targets.length === 0) {
        throw new CallEngineError(400, 'INVALID_INVITEES', '请至少指定 1 名被邀请成员');
      }

      const ts = now();
      const ringDeadline = ts + ringTimeoutMs;
      const invited: string[] = [];
      const busyUsers: string[] = [];
      let remainingSlots = groupMaxParticipants - activeCount;

      for (const uid of targets) {
        const existing = participants.find((p) => p.user_id === uid);
        if (existing && BUSY_PARTICIPANT_STATUSES.has(existing.status)) {
          continue; // 已在通话或振铃中，忽略重复邀请
        }
        if (remainingSlots <= 0) {
          throw new CallEngineError(409, 'GROUP_CALL_FULL', '群通话人数已达上限');
        }
        const otherBusy = findUserActiveCallId(uid, input.callId);
        if (otherBusy) {
          busyUsers.push(uid);
          continue;
        }
        remainingSlots -= 1;
        if (existing) {
          database
            .prepare(
              `UPDATE call_participants
               SET status = 'INVITED', ring_deadline_at = ?, left_at = NULL
               WHERE call_id = ? AND user_id = ?`,
            )
            .run(ringDeadline, input.callId, uid);
        } else {
          database
            .prepare(
              `INSERT INTO call_participants
                (call_id, user_id, rtc_uid, status, device_id, ring_deadline_at)
               VALUES (?, ?, ?, 'INVITED', '', ?)`,
            )
            .run(input.callId, uid, resolveRtcUid(uid), ringDeadline);
        }
        invited.push(uid);
      }

      const nextSession = invited.length > 0 ? bumpSession(input.callId, {}) : session;
      const updatedParticipants = getParticipantRows(input.callId);

      if (invited.length > 0) {
        const mediaLabel = nextSession.media_type === 'video' ? '视频通话' : '语音通话';
        effects.signals.push({
          from: input.inviterId,
          toUsers: invited,
          action: 'emkit.call.invite',
          ext: {
            callId: nextSession.call_id,
            callType: 'group',
            mediaType: nextSession.media_type,
            groupId: nextSession.conversation_id,
            channelName: nextSession.channel_name,
            initiatorId: input.inviterId,
            status: nextSession.status,
            stateVersion: nextSession.state_version,
            ringDeadlineAt: ringDeadline,
            serverTimestamp: ts,
          },
          push: {
            title: `群${mediaLabel}邀请`,
            content: `${input.inviterId} 邀请你加入群${mediaLabel}`,
            ttlSeconds: Math.ceil(ringTimeoutMs / 1000),
          },
        });
      }

      const payload = {
        call: buildSnapshot(nextSession, updatedParticipants),
        invited,
        busyUsers,
      };
      saveIdempotent(input.requestId, input.inviterId, 'invite-more', payload);
      return payload;
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 9. 通话中心跳保活（含弱网恢复） ====================

  async function heartbeat(input: {
    callId: string;
    userId: string;
  }): Promise<{ call: CallSnapshot; recovered: boolean }> {
    const effects: SideEffects = { signals: [], records: [] };

    const result = database.transaction(() => {
      const session = getSessionRow(input.callId);
      if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
      if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
        throw new CallEngineError(409, 'CALL_ALREADY_ENDED', '通话已结束', {
          status: session.status,
        });
      }

      const participants = getParticipantRows(input.callId);
      const me = participants.find((p) => p.user_id === input.userId);
      if (!me || (me.status !== 'JOINED' && me.status !== 'RECONNECTING')) {
        throw new CallEngineError(409, 'NOT_IN_ROOM', '当前成员不在通话房间内');
      }

      const ts = now();
      const wasReconnecting = me.status === 'RECONNECTING';

      database
        .prepare(
          `UPDATE call_participants
           SET status = 'JOINED', last_heartbeat_at = ?, reconnect_deadline_at = NULL
           WHERE call_id = ? AND user_id = ?`,
        )
        .run(ts, input.callId, input.userId);

      let nextSession = session;
      if (wasReconnecting) {
        const nextStatus: CallSessionStatus =
          session.call_type === 'single' && session.status === 'RECONNECTING'
            ? 'CONNECTED'
            : session.status;
        nextSession = bumpSession(input.callId, { status: nextStatus });

        const updatedParticipants = getParticipantRows(input.callId);
        const notifyUsers = updatedParticipants
          .filter((p) => p.user_id !== input.userId && BUSY_PARTICIPANT_STATUSES.has(p.status))
          .map((p) => p.user_id);
        if (notifyUsers.length > 0) {
          effects.signals.push({
            from: input.userId,
            toUsers: notifyUsers,
            action: 'emkit.call.reconnected',
            ext: {
              callId: nextSession.call_id,
              userId: input.userId,
              status: nextSession.status,
              stateVersion: nextSession.state_version,
              serverTimestamp: ts,
            },
          });
        }
      }

      return {
        call: buildSnapshot(nextSession, getParticipantRows(input.callId)),
        recovered: wasReconnecting,
      };
    })();

    await flushEffects(effects);
    return result;
  }

  // ==================== 10. 声网 RTC Token 临期续期 ====================

  function renewToken(input: { callId: string; userId: string }): { rtc: RtcCredentials } {
    const session = getSessionRow(input.callId);
    if (!session) throw new CallEngineError(404, 'CALL_NOT_FOUND', '通话不存在');
    if (!ACTIVE_SESSION_STATUSES.has(session.status)) {
      throw new CallEngineError(409, 'CALL_ALREADY_ENDED', '通话已结束');
    }
    const me = getParticipantRows(input.callId).find((p) => p.user_id === input.userId);
    if (!me || (me.status !== 'JOINED' && me.status !== 'RECONNECTING')) {
      throw new CallEngineError(403, 'NOT_IN_ROOM', '仅在房成员可续期 Token');
    }
    return { rtc: issueRtcToken(session.channel_name, me.rtc_uid) };
  }

  // ==================== 11. 权威快照查询（防幽灵来电 / 重连对齐 / 群横幅） ====================

  function getCallSnapshot(callId: string): CallSnapshot | null {
    const session = getSessionRow(callId);
    if (!session) return null;
    return buildSnapshot(session, getParticipantRows(callId));
  }

  function getActiveCalls(
    userId: string,
    groupIds: string[] = [],
  ): {
    myActiveCall: CallSnapshot | null;
    myActiveRtc: RtcCredentials | null;
    groupActiveCalls: CallSnapshot[];
  } {
    const activeId = findUserActiveCallId(userId);
    let myActiveCall: CallSnapshot | null = null;
    let myActiveRtc: RtcCredentials | null = null;

    if (activeId) {
      const session = getSessionRow(activeId)!;
      const participants = getParticipantRows(activeId);
      myActiveCall = buildSnapshot(session, participants);
      const me = participants.find((p) => p.user_id === userId);
      // 若用户已在房或处于断线宽限期，直接下发新 Token 以便冷启动秒级恢复进房
      if (me && (me.status === 'JOINED' || me.status === 'RECONNECTING')) {
        myActiveRtc = issueRtcToken(session.channel_name, me.rtc_uid);
      }
    }

    const groupActiveCalls: CallSnapshot[] = [];
    const cleanGroupIds = Array.from(new Set(groupIds.map((g) => g.trim()).filter(Boolean)));
    if (cleanGroupIds.length > 0) {
      const placeholders = cleanGroupIds.map(() => '?').join(',');
      const rows = database
        .prepare(
          `SELECT * FROM call_sessions
           WHERE call_type = 'group' AND status = 'ACTIVE' AND conversation_id IN (${placeholders})`,
        )
        .all(...cleanGroupIds) as SessionRow[];
      for (const s of rows) {
        groupActiveCalls.push(buildSnapshot(s, getParticipantRows(s.call_id)));
      }
    }

    return { myActiveCall, myActiveRtc, groupActiveCalls };
  }

  // ==================== 12. 后台定时巡检（振铃超时 / 心跳弱网 / 宽限期满掉线） ====================

  async function tick(): Promise<{
    timedOutCalls: string[];
    reconnectingUsers: Array<{ callId: string; userId: string }>;
    droppedUsers: Array<{ callId: string; userId: string }>;
  }> {
    const effects: SideEffects = { signals: [], records: [] };
    const timedOutCalls: string[] = [];
    const reconnectingUsers: Array<{ callId: string; userId: string }> = [];
    const droppedUsers: Array<{ callId: string; userId: string }> = [];

    database.transaction(() => {
      const ts = now();

      // (1) 处理 1v1 振铃超时
      const expiredSingles = database
        .prepare(
          `SELECT * FROM call_sessions
           WHERE call_type = 'single'
             AND status IN ('INVITING', 'RINGING')
             AND ring_deadline_at IS NOT NULL
             AND ring_deadline_at <= ?`,
        )
        .all(ts) as SessionRow[];

      for (const s of expiredSingles) {
        database
          .prepare(
            `UPDATE call_participants
             SET status = CASE WHEN user_id = ? THEN 'LEFT' ELSE 'TIMEOUT' END,
                 ring_deadline_at = NULL, left_at = ?
             WHERE call_id = ?`,
          )
          .run(s.initiator_id, ts, s.call_id);

        const updated = bumpSession(s.call_id, {
          status: 'TIMEOUT',
          endReason: 'timeout',
          endedAt: ts,
          ringDeadlineAt: null,
        });
        const participants = getParticipantRows(s.call_id);
        effects.signals.push({
          from: updated.initiator_id,
          toUsers: participants.map((p) => p.user_id),
          action: 'emkit.call.timeout',
          ext: {
            callId: updated.call_id,
            status: updated.status,
            stateVersion: updated.state_version,
            cancelPush: true,
            serverTimestamp: ts,
          },
        });
        pushRecordEffect(effects, updated, participants);
        timedOutCalls.push(s.call_id);
      }

      // (2) 处理群聊个人振铃超时
      const expiredGroupInvitees = database
        .prepare(
          `SELECT p.* FROM call_participants p
           JOIN call_sessions s ON s.call_id = p.call_id
           WHERE s.call_type = 'group' AND s.status = 'ACTIVE'
             AND p.status IN ('INVITED', 'RINGING')
             AND p.ring_deadline_at IS NOT NULL
             AND p.ring_deadline_at <= ?`,
        )
        .all(ts) as ParticipantRow[];

      const touchedGroups = new Set<string>();
      for (const p of expiredGroupInvitees) {
        database
          .prepare(
            `UPDATE call_participants
             SET status = 'TIMEOUT', ring_deadline_at = NULL, left_at = ?
             WHERE call_id = ? AND user_id = ?`,
          )
          .run(ts, p.call_id, p.user_id);
        touchedGroups.add(p.call_id);
        effects.signals.push({
          from: p.user_id,
          toUsers: [p.user_id],
          action: 'emkit.call.timeout',
          ext: {
            callId: p.call_id,
            userId: p.user_id,
            cancelPush: true,
            serverTimestamp: ts,
          },
        });
      }
      for (const gid of touchedGroups) {
        bumpSession(gid, {});
        maybeRecycleGroupSession(gid, 'no_answer', effects);
      }

      // (3) 处理心跳超时 -> 进入 RECONNECTING 宽限期
      const staleMembers = database
        .prepare(
          `SELECT p.*, s.call_type FROM call_participants p
           JOIN call_sessions s ON s.call_id = p.call_id
           WHERE s.status IN ('CONNECTED', 'RECONNECTING', 'ACTIVE')
             AND p.status = 'JOINED'
             AND p.last_heartbeat_at IS NOT NULL
             AND p.last_heartbeat_at <= ?`,
        )
        .all(ts - heartbeatTimeoutMs) as Array<ParticipantRow & { call_type: CallType }>;

      for (const m of staleMembers) {
        const deadline = ts + reconnectGraceMs;
        database
          .prepare(
            `UPDATE call_participants
             SET status = 'RECONNECTING', reconnect_deadline_at = ?
             WHERE call_id = ? AND user_id = ?`,
          )
          .run(deadline, m.call_id, m.user_id);

        const nextSession = bumpSession(m.call_id, {
          status: m.call_type === 'single' ? 'RECONNECTING' : undefined,
        });
        const notifyUsers = getParticipantRows(m.call_id)
          .filter((p) => p.user_id !== m.user_id && BUSY_PARTICIPANT_STATUSES.has(p.status))
          .map((p) => p.user_id);

        if (notifyUsers.length > 0) {
          effects.signals.push({
            from: m.user_id,
            toUsers: notifyUsers,
            action: 'emkit.call.reconnecting',
            ext: {
              callId: nextSession.call_id,
              userId: m.user_id,
              status: nextSession.status,
              reconnectDeadlineAt: deadline,
              stateVersion: nextSession.state_version,
              serverTimestamp: ts,
            },
          });
        }
        reconnectingUsers.push({ callId: m.call_id, userId: m.user_id });
      }

      // (4) 处理宽限期满未恢复 -> 裁决 DROPPED
      const expiredReconnects = database
        .prepare(
          `SELECT p.*, s.call_type FROM call_participants p
           JOIN call_sessions s ON s.call_id = p.call_id
           WHERE s.status IN ('CONNECTED', 'RECONNECTING', 'ACTIVE')
             AND p.status = 'RECONNECTING'
             AND p.reconnect_deadline_at IS NOT NULL
             AND p.reconnect_deadline_at <= ?`,
        )
        .all(ts) as Array<ParticipantRow & { call_type: CallType }>;

      for (const m of expiredReconnects) {
        const currentSession = getSessionRow(m.call_id);
        if (!currentSession || !ACTIVE_SESSION_STATUSES.has(currentSession.status)) continue;

        database
          .prepare(
            `UPDATE call_participants
             SET status = 'DROPPED', reconnect_deadline_at = NULL, left_at = ?
             WHERE call_id = ? AND user_id = ?`,
          )
          .run(ts, m.call_id, m.user_id);
        droppedUsers.push({ callId: m.call_id, userId: m.user_id });

        if (currentSession.call_type === 'single') {
          database
            .prepare(
              `UPDATE call_participants
               SET status = CASE WHEN user_id = ? THEN 'DROPPED' ELSE 'LEFT' END,
                   reconnect_deadline_at = NULL, left_at = COALESCE(left_at, ?)
               WHERE call_id = ?`,
            )
            .run(m.user_id, ts, m.call_id);

          const updated = bumpSession(m.call_id, {
            status: 'ENDED',
            endReason: 'dropped',
            endedAt: ts,
          });
          const participants = getParticipantRows(m.call_id);
          effects.signals.push({
            from: m.user_id,
            toUsers: participants.map((p) => p.user_id),
            action: 'emkit.call.ended',
            ext: {
              callId: updated.call_id,
              status: updated.status,
              endReason: 'dropped',
              droppedUserId: m.user_id,
              stateVersion: updated.state_version,
              serverTimestamp: ts,
            },
          });
          pushRecordEffect(effects, updated, participants);
        } else {
          const nextSession = bumpSession(m.call_id, {});
          const notifyUsers = getParticipantRows(m.call_id)
            .filter((p) => p.user_id !== m.user_id && BUSY_PARTICIPANT_STATUSES.has(p.status))
            .map((p) => p.user_id);
          if (notifyUsers.length > 0) {
            effects.signals.push({
              from: m.user_id,
              toUsers: notifyUsers,
              action: 'emkit.call.participant_dropped',
              ext: {
                callId: nextSession.call_id,
                userId: m.user_id,
                stateVersion: nextSession.state_version,
                serverTimestamp: ts,
              },
            });
          }
          maybeRecycleGroupSession(m.call_id, 'dropped', effects);
        }
      }
    })();

    await flushEffects(effects);
    return { timedOutCalls, reconnectingUsers, droppedUsers };
  }

  // ==================== 13. 声网 NCS Webhook 处理（验签 + 去重 + 乱序保护） ====================

  /** 校验声网 NCS HMAC 签名（支持 Agora-Signature-V2 SHA256 与 Agora-Signature SHA1） */
  function verifyAgoraNcsSignature(
    rawBody: string,
    signatureV2?: string,
    signatureV1?: string,
  ): boolean {
    if (!agoraNcsSecret) return true; // 未配置密钥时允许本地开发联调
    if (signatureV2) {
      const expected = crypto
        .createHmac('sha256', agoraNcsSecret)
        .update(rawBody, 'utf8')
        .digest('hex');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(signatureV2, 'utf8');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    if (signatureV1) {
      const expected = crypto
        .createHmac('sha1', agoraNcsSecret)
        .update(rawBody, 'utf8')
        .digest('hex');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(signatureV1, 'utf8');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    return false;
  }

  async function handleAgoraNcsEvent(input: {
    rawBody: string;
    signatureV2?: string;
    signatureV1?: string;
    body: {
      noticeId: string;
      productId?: number;
      eventType: number;
      notifyMs?: number;
      payload?: {
        channelName?: string;
        uid?: number;
        clientSeq?: number;
        reason?: number;
      };
    };
  }): Promise<{ accepted: boolean; duplicate?: boolean; ignored?: string }> {
    if (!verifyAgoraNcsSignature(input.rawBody, input.signatureV2, input.signatureV1)) {
      throw new CallEngineError(403, 'INVALID_NCS_SIGNATURE', '声网 NCS 签名校验失败');
    }

    const effects: SideEffects = { signals: [], records: [] };
    const { noticeId, eventType, payload } = input.body;
    const channelName = payload?.channelName ?? '';
    const uid = Number(payload?.uid ?? 0);
    const clientSeq = Number(payload?.clientSeq ?? 0);

    const outcome = database.transaction(() => {
      const ts = now();
      // 1. noticeId 幂等去重
      const dup = database
        .prepare('SELECT notice_id FROM agora_ncs_events WHERE notice_id = ?')
        .get(noticeId);
      if (dup) {
        return { accepted: true, duplicate: true };
      }
      database
        .prepare(
          `INSERT INTO agora_ncs_events (notice_id, event_type, channel_name, uid, client_seq, received_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(noticeId, eventType, channelName, uid, clientSeq, ts);

      const session = database
        .prepare('SELECT * FROM call_sessions WHERE channel_name = ?')
        .get(channelName) as SessionRow | undefined;
      if (!session || !ACTIVE_SESSION_STATUSES.has(session.status)) {
        return { accepted: true, ignored: 'session_not_active' };
      }

      // 102: channel_destroy -> 兜底回收无人待接听的僵尸房间
      if (eventType === 102) {
        const participants = getParticipantRows(session.call_id);
        const pending = participants.filter((p) => p.status === 'INVITED' || p.status === 'RINGING');
        if (pending.length === 0) {
          database
            .prepare(
              `UPDATE call_participants
               SET status = CASE WHEN status IN ('JOINED', 'RECONNECTING') THEN 'DROPPED' ELSE status END,
                   reconnect_deadline_at = NULL, left_at = COALESCE(left_at, ?)
               WHERE call_id = ?`,
            )
            .run(ts, session.call_id);

          const updated = bumpSession(session.call_id, {
            status: 'ENDED',
            endReason: 'channel_destroyed',
            endedAt: ts,
          });
          const finalParticipants = getParticipantRows(session.call_id);
          effects.signals.push({
            from: updated.initiator_id,
            toUsers: finalParticipants.map((p) => p.user_id),
            action: 'emkit.call.ended',
            ext: {
              callId: updated.call_id,
              status: updated.status,
              endReason: 'channel_destroyed',
              stateVersion: updated.state_version,
              serverTimestamp: ts,
            },
          });
          pushRecordEffect(effects, updated, finalParticipants);
        }
        return { accepted: true };
      }

      // 103 (join) / 104 (leave) 需按 rtc_uid 匹配成员并用 clientSeq 防乱序
      if (eventType === 103 || eventType === 104) {
        const participant = database
          .prepare('SELECT * FROM call_participants WHERE call_id = ? AND rtc_uid = ?')
          .get(session.call_id, uid) as ParticipantRow | undefined;
        if (!participant) {
          return { accepted: true, ignored: 'participant_not_found' };
        }
        if (clientSeq > 0 && clientSeq < participant.client_seq) {
          return { accepted: true, ignored: 'stale_client_seq' };
        }

        if (eventType === 103) {
          // 成员重新进入声网频道：更新 clientSeq 与心跳，若在重连态则恢复为 JOINED
          const wasReconnecting = participant.status === 'RECONNECTING';
          database
            .prepare(
              `UPDATE call_participants
               SET client_seq = ?, last_heartbeat_at = ?,
                   status = CASE WHEN status = 'RECONNECTING' THEN 'JOINED' ELSE status END,
                   reconnect_deadline_at = CASE WHEN status = 'RECONNECTING' THEN NULL ELSE reconnect_deadline_at END
               WHERE call_id = ? AND user_id = ?`,
            )
            .run(Math.max(clientSeq, participant.client_seq), ts, session.call_id, participant.user_id);

          if (wasReconnecting) {
            bumpSession(session.call_id, {
              status: session.call_type === 'single' ? 'CONNECTED' : undefined,
            });
          }
          return { accepted: true };
        }

        // eventType === 104: 成员异常掉线/离房 -> 加速进入 RECONNECTING 宽限期
        if (participant.status === 'JOINED') {
          const deadline = ts + reconnectGraceMs;
          database
            .prepare(
              `UPDATE call_participants
               SET client_seq = ?, status = 'RECONNECTING', reconnect_deadline_at = ?
               WHERE call_id = ? AND user_id = ?`,
            )
            .run(
              Math.max(clientSeq, participant.client_seq),
              deadline,
              session.call_id,
              participant.user_id,
            );

          const nextSession = bumpSession(session.call_id, {
            status: session.call_type === 'single' ? 'RECONNECTING' : undefined,
          });
          const notifyUsers = getParticipantRows(session.call_id)
            .filter(
              (p) => p.user_id !== participant.user_id && BUSY_PARTICIPANT_STATUSES.has(p.status),
            )
            .map((p) => p.user_id);
          if (notifyUsers.length > 0) {
            effects.signals.push({
              from: participant.user_id,
              toUsers: notifyUsers,
              action: 'emkit.call.reconnecting',
              ext: {
                callId: nextSession.call_id,
                userId: participant.user_id,
                status: nextSession.status,
                reconnectDeadlineAt: deadline,
                stateVersion: nextSession.state_version,
                source: 'agora_ncs',
                serverTimestamp: ts,
              },
            });
          }
        }
        return { accepted: true };
      }

      return { accepted: true, ignored: `unhandled_event_${eventType}` };
    })();

    await flushEffects(effects);
    return outcome;
  }

  // ==================== 14. 设备离线推送 Token 管理 ====================

  function upsertPushDevice(input: {
    userId: string;
    deviceId: string;
    platform: PushDeviceRecord['platform'];
    apnsVoipToken?: string;
    fcmToken?: string;
    vendorToken?: string;
    vendorChannel?: string;
  }): PushDeviceRecord {
    const ts = now();
    database
      .prepare(
        `INSERT INTO user_push_devices
          (user_id, device_id, platform, apns_voip_token, fcm_token, vendor_token, vendor_channel, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, device_id) DO UPDATE SET
           platform = excluded.platform,
           apns_voip_token = excluded.apns_voip_token,
           fcm_token = excluded.fcm_token,
           vendor_token = excluded.vendor_token,
           vendor_channel = excluded.vendor_channel,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.userId,
        input.deviceId,
        input.platform,
        input.apnsVoipToken ?? '',
        input.fcmToken ?? '',
        input.vendorToken ?? '',
        input.vendorChannel ?? '',
        ts,
      );

    return {
      userId: input.userId,
      deviceId: input.deviceId,
      platform: input.platform,
      apnsVoipToken: input.apnsVoipToken ?? '',
      fcmToken: input.fcmToken ?? '',
      vendorToken: input.vendorToken ?? '',
      vendorChannel: input.vendorChannel ?? '',
      updatedAt: ts,
    };
  }

  function deletePushDevice(userId: string, deviceId: string): boolean {
    const res = database
      .prepare('DELETE FROM user_push_devices WHERE user_id = ? AND device_id = ?')
      .run(userId, deviceId);
    return res.changes > 0;
  }

  function listPushDevices(userId: string): PushDeviceRecord[] {
    const rows = database
      .prepare('SELECT * FROM user_push_devices WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userId) as Array<{
      user_id: string;
      device_id: string;
      platform: PushDeviceRecord['platform'];
      apns_voip_token: string;
      fcm_token: string;
      vendor_token: string;
      vendor_channel: string;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      userId: r.user_id,
      deviceId: r.device_id,
      platform: r.platform,
      apnsVoipToken: r.apns_voip_token,
      fcmToken: r.fcm_token,
      vendorToken: r.vendor_token,
      vendorChannel: r.vendor_channel,
      updatedAt: r.updated_at,
    }));
  }

  return {
    invite,
    ring,
    accept,
    reject,
    cancel,
    hangup,
    joinGroupCall,
    inviteMore,
    heartbeat,
    renewToken,
    getCallSnapshot,
    getActiveCalls,
    tick,
    handleAgoraNcsEvent,
    upsertPushDevice,
    deletePushDevice,
    listPushDevices,
  };
}

/** 生产默认 CallKit 引擎单例 */
export const callEngine = createCallEngine();
