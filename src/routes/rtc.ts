import { Router } from 'express';
import agoraToken from 'agora-token';
import { z } from 'zod';
import { config } from '../config.js';
import { findUsersByIds } from '../db.js';
import { requireAuth } from '../session.js';

const { RtcRole, RtcTokenBuilder } = agoraToken;

// Agora channel names: < 64 bytes from this character set.
const tokenBody = z.object({
  channelName: z.string().regex(/^[a-zA-Z0-9 !#$%&()+\-:;<=.>?@[\]^_{}|~,]{1,63}$/, 'invalid channelName'),
});

const uidsQuery = z.object({
  uids: z
    .string()
    .transform((s) => s.split(',').map(Number))
    .pipe(z.array(z.number().int().positive()).min(1).max(100)),
});

export const rtcRouter = Router();
rtcRouter.use('/api/rtc', requireAuth);

rtcRouter.post('/api/rtc/token', (req, res) => {
  const parsed = tokenBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const { channelName } = parsed.data;
  const uid = req.user!.id;
  const token = RtcTokenBuilder.buildTokenWithUid(
    config.agoraAppId,
    config.agoraAppCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    config.agoraTokenTtl,
    config.agoraTokenTtl,
  );
  res.json({ appId: config.agoraAppId, channelName, uid, token, expiresIn: config.agoraTokenTtl });
});

// Maps Agora uids seen in a channel back to Easemob users, for showing call participants.
rtcRouter.get('/api/rtc/users', (req, res) => {
  const parsed = uidsQuery.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'uids must be a comma-separated list of 1-100 integers' });
  }
  const users = findUsersByIds(parsed.data.uids).map((u) => ({
    uid: u.id,
    username: u.username,
    easemobUserId: u.easemob_user_id,
  }));
  res.json({ users });
});
