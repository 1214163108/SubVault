#!/usr/bin/env bash
# Install the SubVault native messaging host on macOS or Linux.
set -euo pipefail

EXTENSION_ID="domeipmeogohlofgahadfifjecafipeb"
HOST_NAME="com.subvault.sync"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

usage() {
  cat <<EOF
用法: ./install-host.sh [-e <扩展ID>] [-d <安装目录>]

  -e <id>   指定扩展 ID（默认 $EXTENSION_ID）
  -d <dir>  指定宿主安装目录（默认见下）
  -h        显示帮助
EOF
}

INSTALL_DIR_OVERRIDE=""
while getopts ":e:d:h" opt; do
  case "$opt" in
    e) EXTENSION_ID="$OPTARG" ;;
    d) INSTALL_DIR_OVERRIDE="$OPTARG" ;;
    h) usage; exit 0 ;;
    :) echo "选项 -$OPTARG 需要一个值" >&2; exit 2 ;;
    \?) echo "未知选项 -$OPTARG" >&2; usage >&2; exit 2 ;;
  esac
done

if ! printf '%s' "$EXTENSION_ID" | grep -Eq '^[a-p]{32}$'; then
  echo "扩展 ID 无效: $EXTENSION_ID（应为 32 位 a-p 小写字母）" >&2
  exit 2
fi
OS="$(uname -s)"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "unsupported architecture: $ARCH" >&2; exit 1 ;;
esac
case "$OS" in
  Darwin) PLATFORM="darwin" ;;
  Linux) PLATFORM="linux" ;;
  *) echo "this script supports macOS and Linux; use install-host.ps1 on Windows" >&2; exit 1 ;;
esac

BINARY="subvault-sync-${PLATFORM}-${ARCH}"
[ -f "$SCRIPT_DIR/$BINARY" ] || { echo "missing $BINARY next to this script" >&2; exit 1; }

if [ -n "$INSTALL_DIR_OVERRIDE" ]; then
  INSTALL_DIR="$INSTALL_DIR_OVERRIDE"
elif [ "$PLATFORM" = "darwin" ]; then
  INSTALL_DIR="$HOME/Library/Application Support/SubVaultSync"
else
  INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/subvault-sync"
fi
mkdir -p "$INSTALL_DIR"
install -m 755 "$SCRIPT_DIR/$BINARY" "$INSTALL_DIR/$BINARY"

MANIFEST="$INSTALL_DIR/$HOST_NAME.json"
cat > "$MANIFEST" <<JSON
{
  "name": "$HOST_NAME",
  "description": "SubVault local encrypted vault sync host",
  "path": "$INSTALL_DIR/$BINARY",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXTENSION_ID/"]
}
JSON

if [ "$PLATFORM" = "darwin" ]; then
  TARGETS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  TARGETS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi
for dir in "${TARGETS[@]}"; do
  mkdir -p "$dir"
  ln -sf "$MANIFEST" "$dir/$HOST_NAME.json"
done

# Read the manifest back so a silent partial install cannot look successful.
if [ ! -x "$INSTALL_DIR/$BINARY" ]; then
  echo "宿主不可执行: $INSTALL_DIR/$BINARY" >&2
  exit 3
fi
for field in '"name": "com.subvault.sync"' '"type": "stdio"' "chrome-extension://$EXTENSION_ID/"; do
  grep -qF "$field" "$MANIFEST" || {
    echo "清单校验失败，缺少: $field" >&2
    exit 3
  }
done
for dir in "${TARGETS[@]}"; do
  [ -e "$dir/$HOST_NAME.json" ] || {
    echo "未注册到: $dir/$HOST_NAME.json" >&2
    exit 3
  }
done

echo "installed $HOST_NAME"
echo "  binary:   $INSTALL_DIR/$BINARY"
echo "  manifest: $MANIFEST"
echo "  扩展 ID:  $EXTENSION_ID"
echo "Restart the browser, then reload the SubVault extension."
