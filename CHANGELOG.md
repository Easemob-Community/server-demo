# 变更日志（CHANGELOG）

## [1.0.1] - 2026-12-19

- **修改人**：dujiepeng
- **修改时间**：2026-12-19
- **修改版本**：1.0.1
- **修改内容**：
  - 将 `server-demo` 从 JS 脚手架重构为 TypeScript + Express 5 + SQLite（`src/index.ts`、`config.ts`、`db.ts`、`easemob.ts`、`session.ts`、`routes/auth.ts`、`routes/rtc.ts`）。
  - 支持用户注册/登录、JWT 登录态校验、环信 IM Token 签发与续签、声网 RTC Token 与 uid 映射接口。
  - 完善 `.env.example` 与 `README.md`，通过 `npm run build` 编译验证。
