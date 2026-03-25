#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

TS=$(date +%Y%m%d_%H%M%S)
OUT="${1:-roccloud_backup_${TS}.tar.gz}"

echo "================================"
echo "  RocCloud 备份打包"
echo "================================"
echo ""

echo "[INFO] 正在打包项目及数据..."

tar czf "$OUT" \
    --exclude='venv' \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='.git' \
    --exclude='.DS_Store' \
    --exclude='Thumbs.db' \
    -C "$(dirname "$(pwd)")" \
    "$(basename "$(pwd)")"

SIZE=$(du -h "$OUT" | cut -f1)
echo ""
echo "[OK] 备份完成: $OUT ($SIZE)"
echo ""
echo "迁移步骤:"
echo "  1. 将 $OUT 拷贝到目标服务器"
echo "  2. 解压: tar xzf $OUT"
echo "  3. 进入目录: cd $(basename "$(pwd)")"
echo "  4. 启动服务: bash run.sh"
echo ""
echo "run.sh 会自动创建虚拟环境并安装依赖，无需额外操作。"
