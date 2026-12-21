import express, { type ErrorRequestHandler } from 'express';
import { callEngine } from './callEngine.js';
import { config } from './config.js';
import { EasemobError } from './easemob.js';
import { authRouter } from './routes/auth.js';
import { callsRouter } from './routes/calls.js';
import { mockMapRouter } from './routes/mockMap.js';
import { pushDevicesRouter } from './routes/pushDevices.js';
import { reportsRouter } from './routes/reports.js';
import { rtcRouter } from './routes/rtc.js';
import { usersRouter } from './routes/users.js';

const app = express();
// 保留 rawBody 供声网 NCS Webhook 计算 HMAC-SHA256 签名
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  }),
);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
app.use(authRouter);
app.use(callsRouter);
app.use(mockMapRouter);
app.use(pushDevicesRouter);
app.use(reportsRouter);
app.use(rtcRouter);
app.use(usersRouter);

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof EasemobError) {
    console.error('[easemob]', err.status, JSON.stringify(err.detail));
    return res.status(502).json({ error: 'failed to get Easemob token' });
  }
  console.error(err);
  res.status(500).json({ error: 'internal error' });
};
app.use(errorHandler);

// 启动 CallKit 状态机每秒定时巡检（处理振铃超时、心跳弱网与宽限期满掉线回收）
const callTickTimer = setInterval(() => {
  void callEngine.tick().catch((err) => {
    console.error('[callkit-tick-error]', err);
  });
}, 1000);
callTickTimer.unref();

app.listen(config.port, () => {
  console.log(`server-demo listening on http://localhost:${config.port}`);
});
