# server-demo

环信 UIKit 5.x 六端 Demo（Web / iOS / Android / Flutter / React Native / 鸿蒙）共用的极简 AppServer 示例（Node.js + TypeScript + Express 5 + SQLite）。

## 项目定位

在环信 UIKit 5.x 架构中，**UIKit 本身只与环信 5.x SDK 交互，不依赖任何 AppServer**；所有业务服务端交互（登录鉴权、Token 下发与续期、业务资料托管、用户搜索、RTC Token 等）均由集成方（各端 Demo）对接本服务完成。

本仓库演示如何：
- 维护业务自有用户体系（SQLite `users` 表），托管昵称、头像 URL、个人签名并提供真实模糊搜索；
- 对接环信 REST API（App Token 缓存 + `grant_type=inherit`），为客户端安全下发与续期环信 IM 用户 Token；
- 为音视频通话扩展提供声网 RTC Token 签发与 `uid` 映射；
- 提供零第三方依赖的模拟静态地图缩略图接口，方便六端验证位置消息展示。

```text
客户端 Demo ──用户名/密码──▶ server-demo ──校验 SQLite users 表
                                │
                                └─ App Token + grant_type=inherit ──▶ 环信 REST /token
客户端 Demo ◀── easemobUserId + token + expiresIn + sessionToken ──┘
```

- 每个业务用户自动绑定：环信用户 ID（`easemobUserId`，与小写用户名一致，首次登录通过 `autoCreateUser` 自动在环信侧创建）以及声网 `agoraUid`（用户表自增 `id`）。

---

## 快速部署（3 步）

环境要求：`Node.js >= 20`。

### 第 1 步：克隆仓库

```bash
git clone https://github.com/Easemob-Community/server-demo.git
cd server-demo
```

### 第 2 步：配置环境变量

```bash
cp .env.example .env
```

按实际环信与声网控制台信息编辑 `.env`：

| 环境变量 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `EASEMOB_APP_KEY` | 是 | - | 环信 AppKey，格式 `org#app`，随登录结果返回给客户端 |
| `EASEMOB_ORG_NAME` | 是 | - | 环信组织名（AppKey 中 `#` 前的部分） |
| `EASEMOB_APP_NAME` | 是 | - | 环信应用名（AppKey 中 `#` 后的部分） |
| `EASEMOB_CLIENT_ID` | 是 | - | 环信 REST API Client ID |
| `EASEMOB_CLIENT_SECRET` | 是 | - | 环信 REST API Client Secret |
| `EASEMOB_REST_BASE` | 否 | `https://a1.easemob.com` | 环信 REST API 域名（末尾 `/` 会自动去除） |
| `EASEMOB_USER_TOKEN_TTL` | 否 | 控制台默认 | 签发的用户 IM Token 有效期（秒），留空则使用环信控制台配置 |
| `AGORA_APP_ID` | 是 | - | 声网 RTC App ID（启动时校验非空，若暂不测通话可填占位字符串） |
| `AGORA_APP_CERTIFICATE` | 是 | - | 声网 RTC App 证书（同上，启动时校验非空） |
| `AGORA_TOKEN_TTL` | 否 | `3600` | 声网 RTC Token 有效期（秒） |
| `JWT_SECRET` | 是 | - | App 登录态（JWT，有效期 7 天）签名密钥，请使用足够长的随机字符串 |
| `DB_PATH` | 否 | `data/app.db` | SQLite 数据库文件路径，启动时自动创建目录与数据表 |
| `PORT` | 否 | `3000` | HTTP 服务监听端口 |

> [!IMPORTANT]
> **测试应用 REST 地址提醒**：若使用环信测试应用 `easemob-demo#support-ngi`，`EASEMOB_REST_BASE` **必须**设为 `https://ngi-a1.easemob.com`（不要使用默认的 `https://a1.easemob.com`，否则环信 REST 会返回 `client_id does not match`）。

> [!CAUTION]
> **安全要求**：`EASEMOB_CLIENT_ID`、`EASEMOB_CLIENT_SECRET`、`AGORA_APP_CERTIFICATE` 与 `JWT_SECRET` 仅允许保存在服务端 `.env` 中（`.env` 已被 `.gitignore` 忽略，请勿提交到 Git 仓库），**严禁将 Client ID / Client Secret 放入任何客户端代码**。

### 第 3 步：安装依赖并启动

```bash
npm install
npm run dev            # 开发模式（tsx watch 热重载）
# 或生产构建启动
npm run build && npm start
```

服务默认监听 `http://localhost:3000`，启动后可用健康检查确认运行状态：

```bash
curl http://localhost:3000/health
# 期望返回: {"status":"ok"}
```

---

## HTTP API 清单

除特别标注外，请求体与响应体均为 `application/json`。标注「需鉴权」的接口须在请求头携带登录返回的 `sessionToken`：

```http
Authorization: Bearer <sessionToken>
```

未携带、过期或无效时统一返回 `401`：`{"error": "unauthorized"}`。

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/health` | 否 | 服务健康检查 |
| `POST` | `/api/register` | 否 | 注册业务账号 |
| `POST` | `/api/login` | 否 | 登录并签发环信 IM Token 与 App 登录态 |
| `POST` | `/api/easemob/token` | 是 | 续签当前用户的环信 IM Token |
| `GET` | `/api/me` | 是 | 获取当前登录用户资料 |
| `PATCH` | `/api/me` | 是 | 修改当前登录用户昵称、头像 URL、个人签名 |
| `GET` | `/api/users/search` | 是 | 按用户名或昵称模糊搜索已注册用户 |
| `GET` | `/api/mock-map` | 否 | 动态生成模拟静态地图 PNG 缩略图 |
| `POST` | `/api/messages/report` | 是 | 提交业务侧消息举报并持久化至 SQLite（环信 5.x 不再提供客户端举报） |
| `GET` | `/api/messages/reports` | 是 | 查询当前用户提交过的消息举报记录 |
| `POST` | `/api/rtc/token` | 是 | 签发声网 RTC 频道 Token |
| `GET` | `/api/rtc/users` | 是 | 按声网 `uid` 批量反查用户信息 |

### 1. `GET /health`

健康检查。

- **响应 `200`**：
```json
{ "status": "ok" }
```

### 2. `POST /api/register`

注册新用户。

- **请求体**：
```json
{ "username": "alice", "password": "x123456" }
```
- **字段规则**：
  - `username`：1–64 位，允许 `a-z 0-9 _ - .`（自动去除首尾空白并转小写），同时作为 `easemobUserId` 与默认 `nickname`。
  - `password`：6–64 位。
- **响应**：

| 状态码 | 响应示例 | 说明 |
| :--- | :--- | :--- |
| `201` | `{ "username": "alice", "easemobUserId": "alice" }` | 注册成功 |
| `400` | `{ "error": "username must be 1-64 chars of a-z 0-9 _ - ." }` | 参数不合法 |
| `409` | `{ "error": "username already exists" }` | 用户名已存在 |

### 3. `POST /api/login`

校验用户名与密码，向环信 REST 签发用户 IM Token，并返回 App 登录态 JWT。

- **请求体**：
```json
{ "username": "alice", "password": "x123456" }
```
- **响应 `200`**：
```json
{
  "username": "alice",
  "easemobUserId": "alice",
  "nickname": "alice",
  "avatarUrl": "",
  "signature": "",
  "agoraUid": 1,
  "appKey": "your-org#your-app",
  "token": "<easemob_im_token>",
  "expiresIn": 86400,
  "sessionToken": "<jwt_session_token>"
}
```
- **错误响应**：
  - `401`：`{ "error": "invalid username or password" }`（参数不合法或用户名/密码错误）
  - `502`：`{ "error": "failed to get Easemob token" }`（向环信签发 Token 失败，详情见服务端日志）
- **字段说明**：
  - `token` / `expiresIn`：环信 IM Token 及有效期（秒），客户端使用 `easemobUserId` + `token` 登录环信 SDK。
  - `sessionToken`：App 登录态 JWT（有效期 7 天），用于调用下方需鉴权接口。

### 4. `POST /api/easemob/token`（需鉴权）

续签当前登录用户的环信 IM Token。当环信 SDK 触发 Token 即将过期回调时调用，拿到新 Token 后调用 SDK 的 `renewToken`。

- **响应 `200`**：
```json
{
  "token": "<new_easemob_im_token>",
  "expiresIn": 86400
}
```
- **错误响应**：`401` 未鉴权、`502` 环信签发失败。

### 5. `GET /api/me`（需鉴权）

获取当前登录用户的个人资料。

- **响应 `200`**：
```json
{
  "userId": "alice",
  "username": "alice",
  "easemobUserId": "alice",
  "nickname": "Alice",
  "avatarUrl": "https://example.com/avatar.png",
  "signature": "Hello Easemob"
}
```

### 6. `PATCH /api/me`（需鉴权）

局部修改当前登录用户的昵称、头像 URL 与个人签名（均为可选字段，仅更新传入的字段，自动去除首尾空白）。

- **请求体**：
```json
{
  "nickname": "Alice",
  "avatarUrl": "https://example.com/avatar.png",
  "signature": "Hello Easemob"
}
```
- **字段限制**：`nickname` ≤ 64 字符、`avatarUrl` ≤ 512 字符、`signature` ≤ 200 字符。
- **响应**：
  - `200`：返回更新后的完整公开资料对象（格式同 `GET /api/me`）。
  - `400`：参数超长或类型不合法。
  - `401`：未鉴权。
  - `404`：`{ "error": "user not found" }`。

### 7. `GET /api/users/search?q=<keyword>`（需鉴权）

按 `username` 或 `nickname` 不区分大小写模糊搜索真实已注册用户（自动排除当前登录用户，按 `username` 升序最多返回 20 条；`q` 为空时直接返回空列表）。

- **请求示例**：`GET /api/users/search?q=ali`
- **响应 `200`**：
```json
{
  "users": [
    {
      "userId": "alice",
      "username": "alice",
      "easemobUserId": "alice",
      "nickname": "Alice",
      "avatarUrl": "",
      "signature": ""
    }
  ]
}
```

### 8. `GET /api/mock-map?lat=<lat>&lng=<lng>`

根据经纬度实时渲染一张 `460×220` 标准 PNG 模拟静态地图（含路网、水系、公园绿地与中心红色定位大头针），供六端验证位置消息 `ext.thumbnailUrl` 展示，无需第三方地图 Key。

- **查询参数**：
  - `lat`：纬度（可选，默认 `39.9087`）
  - `lng`：经度（可选，默认 `116.3975`）
- **响应 `200`**：二进制 `image/png` 图片（附带 `Cache-Control: public, max-age=86400` 与 `Access-Control-Allow-Origin: *`）。

### 9. `POST /api/rtc/token`（需鉴权）

为当前用户签发声网 RTC 频道 Token（角色为 `PUBLISHER`，`uid` 为该用户在 SQLite 中的自增 `id`）。

- **请求体**：
```json
{ "channelName": "room1" }
```
- **字段规则**：`channelName` 为 1–63 位声网合法频道字符。
- **响应 `200`**：
```json
{
  "appId": "your-agora-app-id",
  "channelName": "room1",
  "uid": 1,
  "token": "<agora_rtc_token>",
  "expiresIn": 3600
}
```
- **错误响应**：`400`（`invalid channelName`）、`401`（未鉴权）。

### 10. `GET /api/rtc/users?uids=1,2,3`（需鉴权）

将声网频道内的 `uid` 批量映射回业务与环信用户信息，便于多人音视频通话界面展示成员。

- **查询参数**：`uids` 为逗号分隔的 1–100 个正整数。
- **响应 `200`**：
```json
{
  "users": [
    { "uid": 1, "username": "alice", "easemobUserId": "alice" }
  ]
}
```
- **错误响应**：`400`（`uids must be a comma-separated list of 1-100 integers`）、`401`（未鉴权）。

---

## 六端客户端联调回环地址速查表

当 `server-demo` 运行在本机 `http://localhost:3000` 时，各端 Demo 访问地址与端口转发方式如下：

| 客户端运行环境 | 端口转发命令（如需） | Demo 中填写的 AppServer 地址 |
| :--- | :--- | :--- |
| **Web（桌面/移动浏览器）** | 无需 | `http://localhost:3000` |
| **iOS 模拟器** | 无需（与宿主机共享回环） | `http://localhost:3000` |
| **Android 模拟器（AVD）** | 无需（或执行 `adb reverse tcp:3000 tcp:3000`） | `http://10.0.2.2:3000`（转发后可用 `http://localhost:3000`） |
| **Android 真机（USB）** | `adb reverse tcp:3000 tcp:3000` | `http://localhost:3000` |
| **鸿蒙模拟器 / 真机** | `hdc rport tcp:3000 tcp:3000` | `http://127.0.0.1:3000`（或 `http://localhost:3000`） |
| **Flutter / React Native** | 按实际目标平台遵循上方 iOS / Android 规则 | iOS 模拟器 `http://localhost:3000`；Android 模拟器 `http://10.0.2.2:3000` 或 `adb reverse` 后 `http://localhost:3000` |
| **各端真机（同一局域网 Wi-Fi）** | 无需（需确保宿主机防火墙放行 `3000` 端口） | `http://<宿主机局域网IP>:3000` |

---

## 配套六端 UIKit 仓库

| 平台 | 仓库地址 |
| :--- | :--- |
| **Web** | [Easemob-Community/easemob-uikit-web5.x](https://github.com/Easemob-Community/easemob-uikit-web5.x) |
| **iOS** | [Easemob-Community/easemob-uikit-iOS5.x](https://github.com/Easemob-Community/easemob-uikit-iOS5.x) |
| **Android** | [Easemob-Community/easemob-uikit-Android5.x](https://github.com/Easemob-Community/easemob-uikit-Android5.x) |
| **Flutter** | [Easemob-Community/easemob-uikit-flutter5.x](https://github.com/Easemob-Community/easemob-uikit-flutter5.x) |
| **React Native** | [Easemob-Community/easemob-uikit-rn5.x](https://github.com/Easemob-Community/easemob-uikit-rn5.x) |
| **鸿蒙（HarmonyOS）** | [Easemob-Community/easemob-uikit-harmony5.x](https://github.com/Easemob-Community/easemob-uikit-harmony5.x) |

---

## 目录结构

```text
src/
├── index.ts          # Express 入口、/health 与全局错误处理
├── config.ts         # 读取并校验 .env 环境变量
├── db.ts             # SQLite users 表管理、资料更新与模糊搜索
├── easemob.ts        # 环信 REST 封装（App Token 缓存、inherit 签发用户 Token）
├── session.ts        # App 登录态（JWT 签发与 requireAuth 鉴权中间件）
└── routes/
    ├── auth.ts       # /api/register、/api/login、/api/easemob/token
    ├── users.ts      # /api/me（GET/PATCH）、/api/users/search
    ├── mockMap.ts    # /api/mock-map（零依赖动态 PNG 模拟地图）
    ├── reports.ts    # /api/messages/report、/api/messages/reports（业务侧消息举报）
    └── rtc.ts        # /api/rtc/token、/api/rtc/users
```
