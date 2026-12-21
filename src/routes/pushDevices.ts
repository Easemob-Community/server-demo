// server-demo 离线推送设备 Token 管理路由：支持 iOS VoIP PushKit、Android FCM/厂商与鸿蒙 Push Kit 注册解绑。
import { Router } from 'express';
import { z } from 'zod';
import { callEngine } from '../callEngine.js';
import { requireAuth } from '../session.js';

const registerDeviceSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  platform: z.enum(['ios', 'android', 'harmony', 'web', 'desktop']),
  apnsVoipToken: z.string().trim().max(512).optional(),
  fcmToken: z.string().trim().max(512).optional(),
  vendorToken: z.string().trim().max(512).optional(),
  vendorChannel: z.string().trim().max(32).optional(),
});

export const pushDevicesRouter = Router();
pushDevicesRouter.use('/api/push', requireAuth);

/** 上报或更新当前用户的离线推送设备 Token */
pushDevicesRouter.post('/api/push/devices', (req, res) => {
  const parsed = registerDeviceSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const device = callEngine.upsertPushDevice({
    userId: req.user!.easemob_user_id,
    ...parsed.data,
  });
  res.json({ device });
});

/** 查询当前用户已绑定的推送设备列表 */
pushDevicesRouter.get('/api/push/devices', (req, res) => {
  const devices = callEngine.listPushDevices(req.user!.easemob_user_id);
  res.json({ devices });
});

/** 登出时解绑指定推送设备 */
pushDevicesRouter.delete('/api/push/devices/:deviceId', (req, res) => {
  const deleted = callEngine.deletePushDevice(req.user!.easemob_user_id, req.params.deviceId);
  res.json({ deleted });
});
