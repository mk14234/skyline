# 天穹 SKYLINE · 云端版

单文件 3D 联机飞行模拟。后端：`2.2.0-cloud`，支持 PostgreSQL 云端持久化与跨设备联机。

## 两种运行方式

### 1. 先在本机试玩

需要 Node.js 18+：

```bash
node server.js
```

打开 `http://127.0.0.1:8787`。本机模式数据保存在 `data/skyline-db.json`，
只适合本机和同一局域网，不算云端。

### 2. 部署到云端（真实保存 + 不同设备联机）

必须同时具备：

1. 一个公网可访问的服务地址（例如 Render / Railway / 自己的 VPS）；
2. 一个 PostgreSQL 数据库；
3. 服务端环境变量 `DATABASE_URL` 指向该数据库；
4. 设置 `REQUIRE_CLOUD=1`（强制云端模式）。

最快的路径是 **Render Blueprint**：

- 把本目录上传到 GitHub 仓库；
- Render → New → Blueprint → 选择仓库；
- 根目录的 `render.yaml` 会创建 Web Service + PostgreSQL；
- 部署完成得到 `https://skyline-xxxx.onrender.com`；
- 手机、电脑、朋友设备都打开这同一个地址。

详细步骤、Railway/VPS 部署、旧数据迁移和验收清单见 **DEPLOY_CLOUD.md**。

## 为什么必须部署到公网

`node server.js` 即使监听 `0.0.0.0`，也只能被同一局域网设备访问；
两个浏览器在不同网络时，需要公网服务器或内网穿透。

本版联机不再使用 PeerJS 公共信令：房间和飞行状态由同一台 `server.js`
通过 WebSocket 转发。所以两个设备必须访问同一个公网地址。

## 云端数据

设置 `DATABASE_URL` 后，以下数据都会写入 PostgreSQL 的 `skyline_state` 表：

- 账号、密码哈希、有效期、会话
- 好友关系、好友请求
- 聊天大厅消息
- 公告、开发参数
- 注销墓碑

房间列表和飞行状态是实时内存状态，不写入数据库；房间关闭/超时即消失。

验证：

```text
https://你的地址/api/health
```

看到 `"storage": "postgres"`、`"cloud": true` 即表示云端模式生效。

## 管理 / 开发面板

开发面板没有默认密码。需要启动时配置：

```bash
DEV_ADMIN_NAMES=管理员账号 \
DEV_TOTP_SECRET=Base32密钥 \
node server.js
```

云端部署时把这两个变量加到云平台环境变量中；不要写进代码或公开仓库。
`tools/dev-mfa-secret.js` 可辅助生成 TOTP 配置。

## 本机数据迁移

云端数据库为空时，首次启动会使用当前目录的 `data/skyline-db.json` 作为初始快照。
也可以在本地执行：

```bash
npm install
DATABASE_URL="postgres://..." node tools/migrate-db-to-cloud.js ./data/skyline-db.json
```

默认云库已有数据会拒绝覆盖；确认覆盖加 `--force`。

## 重要限制

- 本版使用整份状态快照写 PostgreSQL，请保持 **单个 Web 实例**；不要开多副本同时写。
- 免费云服务可能会休眠，第一次打开需要等待唤醒。
- 公网部署请使用 HTTPS；浏览器在 HTTPS 页面下才能稳定使用麦克风等能力。
