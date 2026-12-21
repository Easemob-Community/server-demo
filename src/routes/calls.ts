// server-demo CallKit REST 路由：暴露 1v1 与群组多人通话状态机全部控制接口、活跃快照查询及声网 NCS Webhook。
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { CallEngineError, callEngine } from '../callEngine.js';
import { requireAuth } from '../session.js';

const inviteSchema = z.object({
  callType: z.enum(['single', 'group']),
  mediaType: z.enum(['audio', 'video']),
  calleeId: z.string().trim().min(1).optional(),
  groupId: z.string().trim().min(1).optional(),
  invitees: z.array(z.string().trim().min(1)).max(64).optional(),
  deviceId: z.string().trim().max(128).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
});

const deviceRequestSchema = z.object({
  deviceId: z.string().trim().max(128).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
});

const hangupSchema = z.object({
  reason: z.string().trim().max(64).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
});

const inviteMoreSchema = z.object({
  invitees: z.array(z.string().trim().min(1)).min(1).max(64),
  requestId: z.string().trim().min(1).max(128).optional(),
});

const agoraNcsSchema = z.object({
  noticeId: z.string().min(1),
  productId: z.number().optional(),
  eventType: z.number().int(),
  notifyMs: z.number().optional(),
  payload: z
    .object({
      channelName: z.string().optional(),
      uid: z.number().optional(),
      clientSeq: z.number().optional(),
      reason: z.number().optional(),
    })
    .optional(),
});

/** 统一转换 CallEngineError 为结构化 HTTP JSON 响应 */
function handleCallError(err: unknown, res: Response): void {
  if (err instanceof CallEngineError) {
    res.status(err.httpStatus).json({
      error: err.message,
      code: err.code,
      ...(err.extra ?? {}),
    });
    return;
  }
  console.error('[calls-route-error]', err);
  res.status(500).json({ error: 'internal error' });
}

/** 扩展 Request 类型，支持读取 express.json verify 保留的原始请求体 */
interface RawBodyRequest extends Request {
  rawBody?: string;
}

export const callsRouter = Router();

// ===== 声网 NCS Webhook 回调（不走用户 JWT 鉴权，改用 Agora-Signature-V2 HMAC 验签） =====
callsRouter.post('/api/webhooks/agora-ncs', async (req: RawBodyRequest, res) => {
  const parsed = agoraNcsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const rawBody = req.rawBody ?? JSON.stringify(req.body);
    const sigV2 = req.header('Agora-Signature-V2') ?? undefined;
    const sigV1 = req.header('Agora-Signature') ?? undefined;
    const result = await callEngine.handleAgoraNcsEvent({
      rawBody,
      signatureV2: sigV2,
      signatureV1: sigV1,
      body: parsed.data,
    });
    res.json(result);
  } catch (err) {
    handleCallError(err, res);
  }
});

// ===== 以下所有 /api/calls/* 接口均需登录 JWT 鉴权 =====
callsRouter.use('/api/calls', requireAuth);

/** 发起 1v1 或群组多人通话 */
callsRouter.post('/api/calls/invite', async (req, res) => {
  const parsed = inviteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.invite({
      initiatorId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 查询当前用户活跃通话及所在群组的进行中通话（冷启动恢复 / 弱网对齐 / 群横幅） */
callsRouter.get('/api/calls/active', (req, res) => {
  const rawGroups = typeof req.query.groupIds === 'string' ? req.query.groupIds : '';
  const groupIds = rawGroups ? rawGroups.split(',').filter(Boolean) : [];
  const data = callEngine.getActiveCalls(req.user!.easemob_user_id, groupIds);
  res.json(data);
});

/** 按 callId 查询权威快照（离线唤醒防幽灵来电校验） */
callsRouter.get('/api/calls/:callId', (req, res) => {
  const call = callEngine.getCallSnapshot(req.params.callId);
  if (!call) return res.status(404).json({ error: '通话不存在', code: 'CALL_NOT_FOUND' });
  res.json({ call });
});

/** 被叫上报已振铃 */
callsRouter.post('/api/calls/:callId/ring', async (req, res) => {
  const parsed = deviceRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.ring({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 接听通话 */
callsRouter.post('/api/calls/:callId/accept', async (req, res) => {
  const parsed = deviceRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.accept({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 拒绝通话 */
callsRouter.post('/api/calls/:callId/reject', async (req, res) => {
  const parsed = deviceRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.reject({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 主叫取消呼叫（1v1 接通前） */
callsRouter.post('/api/calls/:callId/cancel', async (req, res) => {
  const parsed = deviceRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.cancel({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      requestId: parsed.data.requestId,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 挂断 / 离开群通话 */
callsRouter.post('/api/calls/:callId/hangup', async (req, res) => {
  const parsed = hangupSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.hangup({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 群成员从群横幅主动加入群通话 */
callsRouter.post('/api/calls/:callId/join', async (req, res) => {
  const parsed = deviceRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.joinGroupCall({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 群通话中途继续拉人 */
callsRouter.post('/api/calls/:callId/invite-more', async (req, res) => {
  const parsed = inviteMoreSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  try {
    const data = await callEngine.inviteMore({
      callId: req.params.callId,
      inviterId: req.user!.easemob_user_id,
      ...parsed.data,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 通话中心跳保活（每 5s） */
callsRouter.post('/api/calls/:callId/heartbeat', async (req, res) => {
  try {
    const data = await callEngine.heartbeat({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});

/** 声网 RTC Token 临期续期 */
callsRouter.post('/api/calls/:callId/token/renew', (req, res) => {
  try {
    const data = callEngine.renewToken({
      callId: req.params.callId,
      userId: req.user!.easemob_user_id,
    });
    res.json(data);
  } catch (err) {
    handleCallError(err, res);
  }
});
