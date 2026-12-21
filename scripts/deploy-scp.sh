#!/usr/bin/env bash
# 音锁 UnlockTune · 上传到自己的服务器（scp 传输 + ssh 解包）
#
# 用法：
#   ./scripts/deploy-scp.sh root@1.2.3.4
#   ./scripts/deploy-scp.sh root@1.2.3.4 2222            # 指定 SSH 端口
#   SSH_KEY=~/.ssh/ecs.pem ./scripts/deploy-scp.sh root@1.2.3.4
#
# 可选环境变量：
#   DEPLOY_HOST   服务器地址 user@host（也可作为第一个参数传入）
#   SSH_PORT      SSH 端口，默认 22（也可作为第二个参数传入）
#   SSH_KEY       私钥路径，默认使用 ssh 的默认密钥
#   REMOTE_DIR    远端目录，默认 /var/www/music-transfer
#   CLEAN=1       上传前先清空远端目录里的旧文件（默认覆盖式解包，不删除多余文件）
#   DRY_RUN=1     只打包并列出将上传的文件，不连接服务器
#
# 上传内容：除 .git / .workbuddy / .wbapp_* / tests / scripts / node_modules / package.json
# 之外的全部文件（index.html、styles.css、src/、vendor/、README.md 及后续新增资源）。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${1:-${DEPLOY_HOST:-}}"
PORT="${2:-${SSH_PORT:-22}}"
REMOTE_DIR="${REMOTE_DIR:-/var/www/music-transfer}"
CLEAN="${CLEAN:-0}"
DRY_RUN="${DRY_RUN:-0}"

info() { printf '\033[36m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- 参数检查
if [[ -z "$HOST" ]]; then
  cat <<'EOF' >&2
用法: ./scripts/deploy-scp.sh <user@host> [ssh端口]

示例:
  ./scripts/deploy-scp.sh root@47.100.1.2
  ./scripts/deploy-scp.sh ubuntu@ecs.example.com 2222
  SSH_KEY=~/.ssh/ecs.pem ./scripts/deploy-scp.sh root@47.100.1.2
EOF
  exit 1
fi

[[ "$PORT" =~ ^[0-9]+$ ]] || die "SSH 端口必须是数字：$PORT"
[[ "$HOST" == *@* ]] || info "提示：建议使用 user@host 形式（当前为 $HOST，将沿用本机用户名）"

for bin in tar scp ssh; do
  command -v "$bin" >/dev/null 2>&1 || die "缺少命令：$bin"
done

SSH_KEY="${SSH_KEY:-}"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
[[ -n "$SSH_KEY" ]] && SSH_OPTS+=(-i "$SSH_KEY")

# ---------------------------------------------------------------- 本地打包
# Windows Git Bash 下 TMPDIR 常带盘符（C:\...），tar / scp 会把冒号误判为远程主机，
# 因此统一使用 POSIX 风格的 /tmp 作为临时目录
TMP_BASE="${TMPDIR:-/tmp}"
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) TMP_BASE=/tmp ;;
esac
WORKDIR="$(mktemp -d "$TMP_BASE/unlocktune-deploy.XXXXXX")"
TMP="$WORKDIR/unlocktune-deploy.tar.gz"
trap 'rm -rf "$WORKDIR"' EXIT

EXCLUDES=(
  --exclude=./.git
  --exclude=./.workbuddy
  --exclude='./.wbapp_*'
  --exclude=./tests
  --exclude=./scripts
  --exclude=./node_modules
  --exclude=./.gitignore
  --exclude=./.DS_Store
  --exclude=./package.json
)

info "打包项目文件（排除 .git / tests / scripts 等非运行文件）"
( cd "$ROOT" && tar -czf - "${EXCLUDES[@]}" . ) > "$TMP"

SIZE="$(du -h "$TMP" | cut -f1)"
COUNT="$(tar -tzf "$TMP" | grep -vc '/$' || true)"
ok "打包完成：$COUNT 个文件，压缩后 $SIZE"

if [[ "$DRY_RUN" == "1" ]]; then
  echo
  info "DRY_RUN=1，以下是将上传的文件："
  tar -tzf "$TMP" | sed 's|^\./||' | grep -v '/$' | grep -v '^$' | sort
  echo
  info "未连接服务器。去掉 DRY_RUN=1 即可正式上传到 $HOST:$REMOTE_DIR"
  exit 0
fi

# ---------------------------------------------------------------- 连接测试
info "测试 SSH 连接 $HOST:$PORT ..."
ssh -p "$PORT" -o BatchMode=yes "${SSH_OPTS[@]}" "$HOST" "echo ok" >/dev/null 2>&1 \
  || ssh -p "$PORT" "${SSH_OPTS[@]}" "$HOST" "echo ok" >/dev/null \
  || die "无法连接 $HOST:$PORT，请检查地址、端口、密钥或安全组"
ok "SSH 连接正常"

# ---------------------------------------------------------------- 上传并解包
REMOTE_TMP="/tmp/unlocktune-$(date +%Y%m%d%H%M%S).tar.gz"

info "创建远端目录 $REMOTE_DIR"
ssh -p "$PORT" "${SSH_OPTS[@]}" "$HOST" "mkdir -p '$REMOTE_DIR'"

if [[ "$CLEAN" == "1" ]]; then
  info "CLEAN=1，清空远端目录旧文件"
  ssh -p "$PORT" "${SSH_OPTS[@]}" "$HOST" \
    "find '$REMOTE_DIR' -mindepth 1 -maxdepth 1 -exec rm -rf {} +"
fi

info "scp 上传压缩包（$SIZE）..."
scp -P "$PORT" "${SSH_OPTS[@]}" "$TMP" "$HOST:$REMOTE_TMP"

info "远端解包到 $REMOTE_DIR ..."
ssh -p "$PORT" "${SSH_OPTS[@]}" "$HOST" "
  set -e
  tar -xzf '$REMOTE_TMP' -C '$REMOTE_DIR'
  rm -f '$REMOTE_TMP'
  chmod -R a+rX '$REMOTE_DIR'
  if id www-data >/dev/null 2>&1; then chown -R www-data:www-data '$REMOTE_DIR'; fi
"

ok "上传完成：$HOST:$REMOTE_DIR"
echo "  文件已就位。若使用 Nginx，确认 root 指向该目录后执行：nginx -t && systemctl reload nginx"
