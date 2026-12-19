# server-demo

环信 UIKit 5.x AppServer 示例（Node.js + TypeScript + Express + SQLite）。

演示 App 自有用户体系与环信 IM、声网 RTC 的绑定：用户用用户名/密码登录 App，server-demo 校验通过后，向环信签发该用户的 IM token，并下发 App 登录态（JWT）；客户端凭登录态申请声网 RTC token 进行音视频通话。

```
客户端 ──用户名/密码──▶ server-demo ──校验 SQLite 用户表
                          │
                          └─ App Token + grant_type=inherit ──▶ 环信 REST /token
客户端 ◀── easemobUserId + token + expiresIn ──┘
```

- 环信 App Token / Client Secret、声网 App Certificate 只存在于服务端，不下发给客户端。
- 每个用户绑定：环信用户 ID（与用户名一致，首次登录时通过 `autoCreateUser` 自动创建）+ 声网 uid（用户表自增 id）。

## 快速开始

```bash
cp .env.example .env   # 填入自己的环信凭据
npm install
npm run dev            # 开发模式（tsx watch）
# 或
npm run build && npm start
```

默认监听 `http://localhost:3000`，用户数据存放在 `data/app.db`。

## 环境变量

| 变量 | 说明 |
|------|------|
| `EASEMOB_APP_KEY` | 环信 AppKey，格式 `org#app`，随登录结果返回给客户端 |
| `EASEMOB_ORG_NAME` | 组织名 |
| `EASEMOB_APP_NAME` | 应用名 |
| `EASEMOB_CLIENT_ID` | REST Client ID |
| `EASEMOB_CLIENT_SECRET` | REST Client Secret |
| `EASEMOB_REST_BASE` | REST API 地址，默认 `https://a1.easemob.com` |
| `EASEMOB_USER_TOKEN_TTL` | 用户 token 有效期（秒），不填则使用控制台配置 |
| `AGORA_APP_ID` | 声网 App ID |
| `AGORA_APP_CERTIFICATE` | 声网 App 证书 |
| `AGORA_TOKEN_TTL` | RTC token 有效期（秒），默认 `3600` |
| `JWT_SECRET` | App 登录态签名密钥 |
| `DB_PATH` | SQLite 文件路径，默认 `data/app.db` |
| `PORT` | 服务端口，默认 `3000` |

## 接口

### `POST /api/register`

```json
{ "username": "alice", "password": "x123456" }
```

- 用户名：1-64 位 `a-z 0-9 _ - .`（大写自动转小写），同时作为环信用户 ID
- 密码：6-64 位

| 状态码 | 响应 |
|---|---|
| 201 | `{ "username": "alice", "easemobUserId": "alice" }` |
| 400 | 参数不合法 |
| 409 | 用户名已存在 |

### `POST /api/login`

```json
{ "username": "alice", "password": "x123456" }
```

| 状态码 | 响应 |
|---|---|
| 200 | `{ "username", "easemobUserId", "agoraUid", "appKey", "token", "expiresIn", "sessionToken" }` |
| 401 | 用户名或密码错误 |
| 502 | 向环信签发 token 失败（详情见服务端日志） |

- `token` / `expiresIn`：环信 IM token，客户端用 `easemobUserId` + `token` 登录环信 SDK
- `sessionToken`：App 登录态（7 天），调用以下需鉴权接口时放在 `Authorization: Bearer <sessionToken>`

以下接口均需 `Authorization: Bearer <sessionToken>`，否则返回 401。

### `POST /api/easemob/token`

续签环信 IM token，返回 `{ "token", "expiresIn" }`。SDK 提示 token 即将过期时调用，再调用 SDK 的 `renewToken`。

### `POST /api/rtc/token`

```json
{ "channelName": "room1" }
```

返回 `{ "appId", "channelName", "uid", "token", "expiresIn" }`，客户端用该 `uid` 加入声网频道（角色 PUBLISHER）。

### `GET /api/rtc/users?uids=1,2,3`

把频道内的声网 uid 映射回用户（最多 100 个），用于在多人通话中显示成员：

```json
{ "users": [{ "uid": 1, "username": "alice", "easemobUserId": "alice" }] }
```

### `GET /health`

健康检查。

## 目录结构

```
src/
├── index.ts        # Express 入口与错误处理
├── config.ts       # 读取 env 配置
├── db.ts           # SQLite 用户表
├── easemob.ts      # 环信 REST 封装（App Token 缓存、inherit 签发用户 token）
├── session.ts      # App 登录态（JWT 签发 / 鉴权中间件）
└── routes/
    ├── auth.ts     # 注册 / 登录 / 环信 token 续签
    └── rtc.ts      # 声网 RTC token / uid 映射
```
