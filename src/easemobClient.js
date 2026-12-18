const axios = require('axios');
const config = require('./config');

const TOKEN_BUFFER_MS = 5 * 60 * 1000;

const appTokenCache = { value: null, expiresAt: 0 };
const userTokenCache = new Map();

const http = axios.create({
  baseURL: `${config.restBase}/${config.orgName}/${config.appName}`,
  headers: { 'Content-Type': 'application/json' },
});

async function getAppToken() {
  if (appTokenCache.value && Date.now() < appTokenCache.expiresAt) {
    return appTokenCache.value;
  }
  const { data } = await http.post('/token', {
    grant_type: 'client_credentials',
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  appTokenCache.value = data.access_token;
  appTokenCache.expiresAt = Date.now() + Math.max(0, data.expires_in * 1000 - TOKEN_BUFFER_MS);
  return appTokenCache.value;
}

async function getUserToken(userId) {
  const cached = userTokenCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  const appToken = await getAppToken();
  const { data } = await http.post(
    `/token`,
    { grant_type: 'password', username: userId, password: userId },
    { headers: { Authorization: `Bearer ${appToken}` } }
  );
  const token = data.access_token;
  userTokenCache.set(userId, {
    value: token,
    expiresAt: Date.now() + Math.max(0, (data.expires_in || 86400) * 1000 - TOKEN_BUFFER_MS),
  });
  return token;
}

module.exports = { getAppToken, getUserToken };
