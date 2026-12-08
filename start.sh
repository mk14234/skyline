#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if [ -n "${DATABASE_URL:-}" ] && [ ! -d node_modules ]; then
  echo "检测到 DATABASE_URL，正在安装 pg 依赖..."
  npm install --omit=dev --no-audit --no-fund
fi
echo "天穹 SKYLINE 服务端启动中..."
echo "本机访问: http://127.0.0.1:${PORT:-8787}"
echo "局域网访问: http://<本机局域网IP>:${PORT:-8787}"
echo "云端模式: $([ -n "${DATABASE_URL:-}" ] && echo 已配置 DATABASE_URL || echo 未配置)"
exec node server.js
