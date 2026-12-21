# 变更日志（CHANGELOG）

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
