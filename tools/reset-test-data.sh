#!/usr/bin/env bash
# 清理测试数据：把现有数据库归档到 .backup/，然后让服务从空库启动。
# 用法：先停止服务，再执行  bash tools/reset-test-data.sh
#       DATA_DIR=/path/to/data bash tools/reset-test-data.sh
set -euo pipefail

BASE="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$BASE/data}"
BACKUP_DIR="${BACKUP_DIR:-$BASE/.backup}"
PORT="${PORT:-8787}"
STAMP="$(date +%Y%m%d-%H%M%S)"

# 服务仍在运行时禁止清理，避免运行中的进程把旧数据重新写回
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "检测到服务仍在运行（端口 ${PORT}），请先停止服务再执行清理。" >&2
    exit 1
  fi
fi

mkdir -p "$BACKUP_DIR"

moved=0
archive() {
  f="$1"
  [ -e "$f" ] || return 0
  name="$(basename "$f")"
  case "$name" in
    skyline-db.json)     dest="$BACKUP_DIR/skyline-db-$STAMP.json" ;;
    skyline-db.json.tmp) dest="$BACKUP_DIR/skyline-db-tmp-$STAMP.json" ;;
    *)                   dest="$BACKUP_DIR/${name}-$STAMP" ;;
  esac
  mv "$f" "$dest"
  moved=$((moved + 1))
}

archive "$DATA_DIR/skyline-db.json"
archive "$DATA_DIR/skyline-db.json.tmp"
for f in "$DATA_DIR"/skyline-db.json.corrupt-*; do archive "$f"; done

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

if [ "$moved" -eq 0 ]; then
  echo "没有发现测试数据，数据目录为空：$DATA_DIR"
else
  echo "已归档 $moved 个数据文件到：$BACKUP_DIR"
  echo "数据目录已清空：$DATA_DIR（下次启动将创建空库）"
fi
