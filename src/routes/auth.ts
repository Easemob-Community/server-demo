import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { config } from '../config.js';
import { createUser, findUserByUsername } from '../db.js';
import { getUserToken } from '../easemob.js';
import { requireAuth, signSession } from '../session.js';

// Usernames double as Easemob user IDs, so they follow Easemob's ID rules.
const credentials = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_.-]{1,64}$/, 'username must be 1-64 chars of a-z 0-9 _ - .'),
  password: z.string().min(6).max(64),
});

export const authRouter = Router();

authRouter.post('/api/register', async (req, res) => {
  const parsed = credentials.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const { username, password } = parsed.data;
  if (findUserByUsername(username)) {
    return res.status(409).json({ error: 'username already exists' });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  try {
    createUser(username, passwordHash, username);
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'username already exists' });
    }
    throw err;
  }
  res.status(201).json({ username, easemobUserId: username });
});

authRouter.post('/api/login', async (req, res) => {
  const parsed = credentials.safeParse(req.body);
  if (!parsed.success) {
    return res.status(401).json({ error: 'invalid username or password' });
  }
  const { username, password } = parsed.data;
  const user = findUserByUsername(username);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: 'invalid username or password' });
  }
  const token = await getUserToken(user.easemob_user_id);
  res.json({
    username: user.username,
    easemobUserId: user.easemob_user_id,
    nickname: user.nickname || user.username,
    avatarUrl: user.avatar_url || '',
    signature: user.signature || '',
    agoraUid: user.id,
    appKey: config.appKey,
    token: token.access_token,
    expiresIn: token.expires_in,
    sessionToken: signSession(user.id),
  });
});

authRouter.post('/api/easemob/token', requireAuth, async (req, res) => {
  const token = await getUserToken(req.user!.easemob_user_id);
  res.json({ token: token.access_token, expiresIn: token.expires_in });
});
