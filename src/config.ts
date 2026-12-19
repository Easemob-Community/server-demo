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
  jwtSecret: required('JWT_SECRET'),
  sessionTtl: 7 * 24 * 3600,
  dbPath: process.env.DB_PATH || 'data/app.db',
  port: Number(process.env.PORT) || 3000,
};
