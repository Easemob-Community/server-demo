import { config } from './config.js';

const TOKEN_BUFFER_MS = 5 * 60 * 1000;
const baseUrl = `${config.restBase}/${config.orgName}/${config.appName}`;

const appTokenCache = { value: '', expiresAt: 0 };

export class EasemobError extends Error {
  constructor(public status: number, public detail: unknown) {
    super(`Easemob REST request failed with status ${status}`);
  }
}

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new EasemobError(res.status, data);
  return data as T;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
}

async function getAppToken(): Promise<string> {
  if (appTokenCache.value && Date.now() < appTokenCache.expiresAt) {
    return appTokenCache.value;
  }
  const data = await post<TokenResponse>('/token', {
    grant_type: 'client_credentials',
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  appTokenCache.value = data.access_token;
  appTokenCache.expiresAt = Date.now() + Math.max(0, data.expires_in * 1000 - TOKEN_BUFFER_MS);
  return appTokenCache.value;
}

// grant_type=inherit issues a user token with the App Token and creates the Easemob user if missing.
export async function getUserToken(easemobUserId: string): Promise<TokenResponse> {
  const appToken = await getAppToken();
  const data = await post<TokenResponse>(
    '/token',
    {
      grant_type: 'inherit',
      username: easemobUserId,
      autoCreateUser: true,
      ...(config.userTokenTtl !== undefined ? { ttl: config.userTokenTtl } : {}),
    },
    appToken,
  );
  return { access_token: data.access_token, expires_in: data.expires_in };
}
