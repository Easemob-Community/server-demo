# server-demo

环信 UIKit 5.x AppServer 示例，基于 Node.js + Express，对接环信 REST API。

## 功能

- `POST /token` — 根据 `userId` 下发用户登录 token，供各端客户端登录使用
- `GET /health` — 健康检查

## 快速开始

```bash
cp .env.example .env   # 填入自己的环信凭据
npm install
npm start
```

默认监听 `http://localhost:3000`。

## 环境变量

| 变量 | 说明 |
|------|------|
| `EASEMOB_APP_KEY` | 环信 AppKey，格式 `org#app` |
| `EASEMOB_ORG_NAME` | 组织名 |
| `EASEMOB_APP_NAME` | 应用名 |
| `EASEMOB_CLIENT_ID` | REST Client ID |
| `EASEMOB_CLIENT_SECRET` | REST Client Secret |
| `EASEMOB_REST_BASE` | REST API 地址，默认 `https://a1.easemob.com` |
| `PORT` | 服务端口，默认 `3000` |

客户端初始化 SDK 时需要 `EASEMOB_APP_KEY`；服务端调用 REST API 需要 `CLIENT_ID` / `CLIENT_SECRET`。

## 接口

### `POST /token`

请求：

```json
{ "userId": "user001" }
```

响应：

```json
{ "userId": "user001", "token": "<access_token>" }
```

> 当前示例对用户 token 采用 `grant_type=password`，用户名与密码均为 `userId`，请确保测试账号已按此方式注册，或按实际业务调整 `src/easemobClient.js`。

## 目录结构

```
server-demo/
├── .env               # 本地凭据
├── .env.example
├── package.json
├── README.md
└── src/
    ├── index.js       # Express 入口
    ├── config.js      # 读取 env 配置
    ├── easemobClient.js # 环信 REST API 封装（含 token 缓存）
    └── routes/
        └── token.js   # token 下发路由
```
