// 用户资料与真模糊搜索路由：GET /api/me、PATCH /api/me、GET /api/users/search
import { Router } from 'express';
import { z } from 'zod';
import { searchUsers, updateUserProfile, type User } from '../db.js';
import { requireAuth } from '../session.js';

/** 校验个人资料修改请求体 */
const updateMeSchema = z.object({
  nickname: z.string().trim().max(64, 'nickname max 64 chars').optional(),
  avatarUrl: z.string().trim().max(512, 'avatarUrl max 512 chars').optional(),
  signature: z.string().trim().max(200, 'signature max 200 chars').optional(),
});

/** 将数据库用户转为公开资料响应格式 */
function toPublicUser(u: User) {
  return {
    userId: u.easemob_user_id,
    username: u.username,
    easemobUserId: u.easemob_user_id,
    nickname: u.nickname || u.username,
    avatarUrl: u.avatar_url || '',
    signature: u.signature || '',
  };
}

export const usersRouter = Router();

/** 获取当前登录用户的个人资料 */
usersRouter.get('/api/me', requireAuth, (req, res) => {
  res.json(toPublicUser(req.user!));
});

/** 修改当前登录用户的昵称、头像 URL 与个人签名 */
usersRouter.patch('/api/me', requireAuth, (req, res) => {
  const parsed = updateMeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const current = req.user!;
  const updated = updateUserProfile(current.id, {
    nickname: parsed.data.nickname !== undefined ? parsed.data.nickname : current.nickname,
    avatarUrl: parsed.data.avatarUrl !== undefined ? parsed.data.avatarUrl : current.avatar_url,
    signature: parsed.data.signature !== undefined ? parsed.data.signature : current.signature,
  });
  if (!updated) {
    return res.status(404).json({ error: 'user not found' });
  }
  res.json(toPublicUser(updated));
});

/** 按用户名或昵称模糊搜索真实已注册用户 */
usersRouter.get('/api/users/search', requireAuth, (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q) {
    return res.json({ users: [] });
  }
  const rows = searchUsers(q, req.user!.id, 20);
  res.json({ users: rows.map(toPublicUser) });
});
