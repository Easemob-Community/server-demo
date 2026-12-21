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

/**
 * 通过环信 REST API 向指定用户下发 CallKit 状态变更穿透信令（CMD 消息）。
 * - 在线端立即通过 IM CMD 回调收到最新状态；
 * - 可选附带 `push` 配置（如来电邀请时携带离线标题与 TTL 提醒）。
 */
export async function sendCallSignal(input: {
  from: string;
  toUsers: string[];
  action: string;
  ext: Record<string, unknown>;
  push?: {
    title: string;
    content: string;
    ttlSeconds?: number;
  };
}): Promise<void> {
  if (input.toUsers.length === 0) return;
  const appToken = await getAppToken();
  const ext: Record<string, unknown> = { ...input.ext };
  if (input.push) {
    // 环信离线推送扩展字段（作为未接入独立 VoIP/厂商网关时的兜底唤醒）
    ext.em_apns_ext = {
      em_push_title: input.push.title,
      em_push_content: input.push.content,
      em_call_id: input.ext.callId,
    };
    ext.em_force_notification = true;
  }
  await post(
    '/messages/users',
    {
      from: input.from,
      to: input.toUsers,
      type: 'cmd',
      body: { action: input.action },
      ext,
    },
    appToken,
  );
}

/**
 * 通话进入终态后，由 AppServer 统一通过环信 REST API 往对应单聊或群聊写入一条通话记录话单消息。
 * 使用 custom 消息（customEvent = 'emkit_call_record'），六端 UIKit 可统一渲染通话记录气泡。
 */
export async function sendCallRecordMessage(input: {
  conversationType: 'single' | 'group';
  from: string;
  targetId: string;
  record: {
    callId: string;
    callType: 'single' | 'group';
    mediaType: 'audio' | 'video';
    status: string;
    endReason: string;
    durationSec: number;
    summaryText: string;
  };
}): Promise<void> {
  const appToken = await getAppToken();
  const endpoint = input.conversationType === 'group' ? '/messages/chatgroups' : '/messages/users';
  await post(
    endpoint,
    {
      from: input.from,
      to: [input.targetId],
      type: 'custom',
      body: {
        customEvent: 'emkit_call_record',
        customExts: {
          callId: input.record.callId,
          callType: input.record.callType,
          mediaType: input.record.mediaType,
          status: input.record.status,
          endReason: input.record.endReason,
          durationSec: String(input.record.durationSec),
          summaryText: input.record.summaryText,
        },
      },
    },
    appToken,
  );
}
