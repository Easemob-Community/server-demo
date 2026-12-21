# 变更日志（CHANGELOG）

## [1.1.0] - 2026-12-21

- **修改人**：dujiepeng
- **修改时间**：2026-12-21
- **修改版本**：`1.1.0`
- **修改内容**：
  - **CallKit 权威状态机引擎（`src/callEngine.ts`）**：统一实现 1v1 与群组多人二维状态机（房间态 × 成员态），内置 SQLite 事务乐观锁（`state_version`）、`requestId` 弱网幂等重试、占线拦截、多端停铃（`handled_on_other_device`）、单群单房互斥、群横幅主动加入、中途拉人与自动回收房间。
  - **客户端 Kill 与弱网高可靠恢复**：内置每秒后台巡检（`tick()`），支持 45s 振铃超时（含撤销离线推送标记）、15s 心跳超时进入 `RECONNECTING`、30s 宽限期内冷启动恢复（`GET /api/calls/active` 自动重签声网 Token）及宽限期满裁决 `DROPPED`。
  - **声网 RTC 与 NCS Webhook 集成**：准入后自动签发声网 RTC Token 与唯一 `rtcUid`，提供 Token 临期续期接口；新增 `POST /api/webhooks/agora-ncs` 接收声网 NCS `101/102/103/104` 回调（支持 `Agora-Signature-V2` HMAC-SHA256 验签、`noticeId` 去重与 `clientSeq` 防乱序）。
  - **环信信令/话单与离线推送设备管理**：在 `src/easemob.ts` 新增穿透 CMD 状态信令（含离线推送扩展）与终态通话记录自定义消息（`emkit_call_record`）下发；新增 `src/routes/calls.ts` 与 `src/routes/pushDevices.ts` 共 15 个 REST 接口及 5 张 SQLite 表。
  - **全场景自动化测试**：新增 `src/__tests__/callEngine.test.ts`（7 组全链路与边界用例全绿）与 `npm test` 脚本。

## [1.0.4] - 2026-12-21

- **修改人**：dujiepeng
- **修改时间**：2026-12-21
- **修改版本**：`1.0.4`
- **修改内容**：
  - 新增业务侧消息举报持久化能力（SQLite `message_reports` 表）与 HTTP 接口：`POST /api/messages/report`（提交消息举报并落盘）和 `GET /api/messages/reports`（查询当前用户已提交的举报记录）。环信 5.x 客户端 SDK 已明确不支持消息举报，由 AppServer 统一承接。
  - 同步更新中文 `README.md` 接口文档。

## [1.0.3] - 2026-12-20

- **修改人**：dujiepeng
- **修改时间**：2026-12-20
- **修改版本**：1.0.3
- **修改内容**：
  - 补充完善中文 `README.md`：明确作为环信 UIKit 5.x 六端共用极简 AppServer 的定位、3 步快速部署与全部 13 个环境变量说明（醒目标注测试应用 `easemob-demo#support-ngi` 的 `EASEMOB_REST_BASE` 与安全红线）。
  - 补全全部 10 个 HTTP API 清单与请求/响应示例（含 `/health`、`/api/register`、`/api/login`、`/api/easemob/token`、`/api/me`、`/api/users/search`、`/api/mock-map`、`/api/rtc/token`、`/api/rtc/users`）。
  - 新增六端客户端联调回环地址速查表（Web / iOS / Android `adb reverse` 与 `10.0.2.2` / 鸿蒙 `hdc rport` / Flutter / React Native）及六端 UIKit 仓库反向链接，并同步更新目录结构说明。
  - 补记 v1.0.3 新增的 `GET /api/mock-map` 零依赖动态模拟静态地图 PNG 接口。

## [1.0.2] - 2026-12-19

- **修改人**：dujiepeng
- **修改时间**：2026-12-19
- **修改版本**：1.0.2
- **修改内容**：
  - 扩展 SQLite `users` 表（自动迁移兼容已有库），新增 `nickname`、`avatar_url`、`signature`（个人签名）字段。
  - 新增 `GET /api/me`、`PATCH /api/me`（读取与修改个人昵称、头像 URL 与个人签名）及 `GET /api/users/search?q=`（按用户名/昵称模糊搜索真实已注册用户）。
  - `POST /api/login` 响应补充返回 `nickname`、`avatarUrl`、`signature`。

## [1.0.1] - 2026-12-19

- **修改人**：dujiepeng
- **修改时间**：2026-12-19
- **修改版本**：1.0.1
- **修改内容**：
  - 将 `server-demo` 从 JS 脚手架重构为 TypeScript + Express 5 + SQLite（`src/index.ts`、`config.ts`、`db.ts`、`easemob.ts`、`session.ts`、`routes/auth.ts`、`routes/rtc.ts`）。
  - 支持用户注册/登录、JWT 登录态校验、环信 IM Token 签发与续签、声网 RTC Token 与 uid 映射接口。
  - 完善 `.env.example` 与 `README.md`，通过 `npm run build` 编译验证。
