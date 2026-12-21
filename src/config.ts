import 'dotenv/config';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env ${name}, see .env.example`);
  return value;
}

const ttl = process.env.EASEMOB_USER_TOKEN_TTL;

export const config = {
  appKey: required('EASEMOB_APP_KEY'),
  orgName: required('EASEMOB_ORG_NAME'),
  appName: required('EASEMOB_APP_NAME'),
  clientId: required('EASEMOB_CLIENT_ID'),
  clientSecret: required('EASEMOB_CLIENT_SECRET'),
  restBase: (process.env.EASEMOB_REST_BASE || 'https://a1.easemob.com').replace(/\/$/, ''),
  userTokenTtl: ttl ? Number(ttl) : undefined,
  agoraAppId: required('AGORA_APP_ID'),
  agoraAppCertificate: required('AGORA_APP_CERTIFICATE'),
  agoraTokenTtl: Number(process.env.AGORA_TOKEN_TTL) || 3600,
  /** 声网消息通知服务（NCS）回调验签密钥（可选，生产环境必填） */
  agoraNcsSecret: process.env.AGORA_NCS_SECRET || '',
  /** CallKit 振铃超时时间（毫秒，默认 45 秒） */
  callRingTimeoutMs: Number(process.env.CALL_RING_TIMEOUT_MS) || 45_000,
  /** CallKit 心跳超时进入弱网重连的阈值（毫秒，默认 15 秒） */
  callHeartbeatTimeoutMs: Number(process.env.CALL_HEARTBEAT_TIMEOUT_MS) || 15_000,
  /** CallKit 掉线宽限期（毫秒，默认 30 秒） */
  callReconnectGraceMs: Number(process.env.CALL_RECONNECT_GRACE_MS) || 30_000,
  /** 群组多人通话最大人数上限（默认 16 人） */
  callGroupMaxParticipants: Number(process.env.CALL_GROUP_MAX_PARTICIPANTS) || 16,
  jwtSecret: required('JWT_SECRET'),
  sessionTtl: 7 * 24 * 3600,
  dbPath: process.env.DB_PATH || 'data/app.db',
  port: Number(process.env.PORT) || 3000,
};
