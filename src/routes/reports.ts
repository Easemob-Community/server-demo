// 业务侧消息举报路由：POST /api/messages/report、GET /api/messages/reports
// 说明：环信 5.x 客户端 SDK 已明确不支持消息举报，由 AppServer 统一承接与落盘。
import { Router } from 'express';
import { z } from 'zod';
import { createMessageReport, listMessageReportsByReporter } from '../db.js';
import { requireAuth } from '../session.js';

/** 校验消息举报请求体 */
const reportMessageSchema = z.object({
  messageId: z.string().trim().min(1, 'messageId is required').max(128),
  conversationId: z.string().trim().max(128).optional().default(''),
  conversationType: z.string().trim().max(32).optional().default('single'),
  tag: z.string().trim().min(1, 'tag is required').max(64),
  reason: z.string().trim().max(500).optional().default(''),
});

export const reportsRouter = Router();

/** 提交一条消息举报记录并持久化至 SQLite */
reportsRouter.post('/api/messages/report', requireAuth, (req, res) => {
  const parsed = reportMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const reporterId = req.user!.easemob_user_id;
  const record = createMessageReport({
    reporterId,
    messageId: parsed.data.messageId,
    conversationId: parsed.data.conversationId,
    conversationType: parsed.data.conversationType,
    tag: parsed.data.tag,
    reason: parsed.data.reason,
  });
  return res.status(201).json({
    reportId: String(record.id),
    messageId: record.message_id,
    conversationId: record.conversation_id,
    conversationType: record.conversation_type,
    tag: record.tag,
    reason: record.reason,
    reporterId: record.reporter_id,
    status: 'received',
    createdAt: record.created_at,
  });
});

/** 查询当前登录用户提交过的消息举报记录（便于联调与 E2E 校验） */
reportsRouter.get('/api/messages/reports', requireAuth, (req, res) => {
  const rows = listMessageReportsByReporter(req.user!.easemob_user_id, 50);
  return res.json({
    reports: rows.map((r) => ({
      reportId: String(r.id),
      messageId: r.message_id,
      conversationId: r.conversation_id,
      conversationType: r.conversation_type,
      tag: r.tag,
      reason: r.reason,
      reporterId: r.reporter_id,
      status: 'received',
      createdAt: r.created_at,
    })),
  });
});
