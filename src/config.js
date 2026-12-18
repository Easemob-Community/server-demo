require('dotenv').config();

module.exports = {
  appKey: process.env.EASEMOB_APP_KEY,
  orgName: process.env.EASEMOB_ORG_NAME,
  appName: process.env.EASEMOB_APP_NAME,
  clientId: process.env.EASEMOB_CLIENT_ID,
  clientSecret: process.env.EASEMOB_CLIENT_SECRET,
  restBase: (process.env.EASEMOB_REST_BASE || 'https://a1.easemob.com').replace(/\/$/, ''),
  port: Number(process.env.PORT) || 3000,
};
