#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

echo "================================"
echo "  RocCloud - 个人云盘"
echo "================================"
echo ""

# Check Python
if ! command -v python3 &>/dev/null; then
    echo "[ERROR] 未找到 python3，请先安装 Python 3.8+"
    exit 1
fi

PYTHON=python3
PY_VER=$($PYTHON -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')")
echo "[INFO] Python 版本: $PY_VER"

# Create virtual environment if not exists
if [ ! -d "venv" ]; then
    echo "[INFO] 创建虚拟环境..."
    $PYTHON -m venv venv
fi

# Activate
source venv/bin/activate

# Install dependencies
echo "[INFO] 安装依赖..."
pip install -q -r requirements.txt

# Create necessary directories
mkdir -p static/uploads instance

# Start
HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-5000}"

HTTPS="${HTTPS:-false}"

if [ "$HTTPS" = "true" ] || [ "$HTTPS" = "1" ]; then
    CERT="ssl/cert.pem"
    KEY="ssl/key.pem"
    if [ ! -f "$CERT" ] || [ ! -f "$KEY" ]; then
        echo "[INFO] 生成自签名 SSL 证书..."
        mkdir -p ssl
        # Detect server IPs for SAN
        SAN="DNS:localhost,IP:127.0.0.1,IP:0.0.0.0"
        for ip in $(hostname -I 2>/dev/null); do
            SAN="${SAN},IP:${ip}"
        done
        openssl req -x509 -newkey rsa:2048 \
            -keyout "$KEY" -out "$CERT" \
            -days 3650 -nodes \
            -subj "/CN=RocCloud/O=RocCloud" \
            -addext "subjectAltName=${SAN}" \
            -addext "basicConstraints=CA:TRUE" 2>/dev/null
        echo "[INFO] 已生成新证书（含 SAN: ${SAN}）"
        echo "[INFO] 手机/浏览器首次访问需信任证书"
    fi
    export HTTPS=true
    PROTO="https"
else
    PROTO="http"
fi

echo ""
echo "[INFO] 服务启动中..."
echo "[INFO] 访问地址: ${PROTO}://${HOST}:${PORT}"
if [ "$PROTO" = "https" ]; then
    echo "[INFO] 使用自签名证书，浏览器可能提示不安全，点击继续即可"
    echo "[INFO] 如需关闭 HTTPS，去掉 HTTPS=true 重启即可"
fi
echo "[INFO] 默认管理员: admin / admin123"
echo "[INFO] 按 Ctrl+C 停止服务"
echo ""

python3 app.py
