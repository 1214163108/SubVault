#!/usr/bin/env bash
# Remove the SubVault native messaging host from macOS or Linux.
# Pass --remove-data to also delete the shared sync state.
set -euo pipefail

HOST_NAME="com.subvault.sync"
REMOVE_DATA=0
INSTALL_DIR_OVERRIDE=""

usage() {
  cat <<EOF
用法: ./uninstall-host.sh [--remove-data] [-d <安装目录>]

  --remove-data   同时删除共享同步数据（密码库），不可恢复
  -d <dir>        与 install-host.sh -d 对应
  -h              显示帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --remove-data) REMOVE_DATA=1 ;;
    -d) INSTALL_DIR_OVERRIDE="${2:-}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

OS="$(uname -s)"

if [ -n "$INSTALL_DIR_OVERRIDE" ]; then
  INSTALL_DIR="$INSTALL_DIR_OVERRIDE"
elif [ "$OS" = "Darwin" ]; then
  INSTALL_DIR="$HOME/Library/Application Support/SubVaultSync"
else
  INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/subvault-sync"
fi

# The Go host keeps the vault in the per-user config dir, which on Linux is NOT
# the install dir (install: ~/.local/share, data: ~/.config).
if [ "$OS" = "Darwin" ]; then
  DATA_DIR="$HOME/Library/Application Support/SubVaultSync"
else
  DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/SubVaultSync"
fi

if [ "$OS" = "Darwin" ]; then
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
  rm -f "$dir/$HOST_NAME.json"
done
if [ "$REMOVE_DATA" = "1" ]; then
  rm -rf "$INSTALL_DIR" "$DATA_DIR"
  echo "removed host and shared state ($DATA_DIR)"
else
  # Keep the vault: only drop the binary and the manifest. find avoids glob
  # surprises when the install dir contains spaces or backslashes.
  rm -f "$INSTALL_DIR/$HOST_NAME.json"
  find "$INSTALL_DIR" -maxdepth 1 -type f -name 'subvault-sync-*' -delete 2>/dev/null || true
  if [ -f "$DATA_DIR/state.json" ]; then
    echo "removed host (vault kept at $DATA_DIR)"
  else
    echo "removed host (no vault found at $DATA_DIR)"
  fi
fi
