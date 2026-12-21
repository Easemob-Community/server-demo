import express, { type ErrorRequestHandler } from 'express';
import { config } from './config.js';
import { EasemobError } from './easemob.js';
import { authRouter } from './routes/auth.js';
import { mockMapRouter } from './routes/mockMap.js';
import { reportsRouter } from './routes/reports.js';
import { rtcRouter } from './routes/rtc.js';
import { usersRouter } from './routes/users.js';

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
app.use(authRouter);
app.use(mockMapRouter);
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

app.listen(config.port, () => {
  console.log(`server-demo listening on http://localhost:${config.port}`);
});
