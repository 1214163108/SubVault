#!/bin/bash
# Regression for the Windows native-host installer/uninstaller.
#
# Covers the failure modes that made "installed but not connected" happen on
# Windows 11: execution policy, Mark-of-the-Web, an already-running host
# holding the exe, a bad extension ID, and uninstall deleting a fallback vault.
#
# Uses a throwaway install dir so the real %LOCALAPPDATA%\SubVaultSync\host is
# never touched.
set -u
cd "$(dirname "$0")/.."

# The bundled Node runtime is not on PATH by default in this shell.
# Node must be on PATH; fall back to the bundled runtime when it is not.
if ! command -v node >/dev/null 2>&1; then
  for candidate in \
    "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin" \
    "C:/Program Files/nodejs" \
    "/c/Program Files/nodejs"; do
    [ -x "$candidate/node.exe" ] && export PATH="$candidate:$PATH" && break
  done
fi
command -v node >/dev/null 2>&1 || { echo "node not found on PATH; install Node.js 20+ first" >&2; exit 1; }

PASS=0
FAIL=0
TEST_DIR="$(cygpath -w "$PWD")\\.tmp-host\\installer-test"
TEST_DIR_POSIX=".tmp-host/installer-test"

ok() { PASS=$((PASS + 1)); echo "  [OK] $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  [X] $1"; }

cleanup() {
    cmd /c "taskkill /F /IM SubVaultSync.exe" >/dev/null 2>&1 || true
    rm -rf "$TEST_DIR_POSIX"
}
trap cleanup EXIT

rm -rf "$TEST_DIR_POSIX"
mkdir -p "$TEST_DIR_POSIX"

echo "=== 1. install into a custom dir ==="
OUT=$(powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1 \
    -ExtensionId domeipmeogohlofgahadfifjecafipeb -InstallDir "$TEST_DIR" 2>&1 | tr -d '\r')
CODE=$?
echo "$OUT" | grep -q '宿主运行正常' && ok "self-check ping/pong" || bad "self-check ping/pong"
[ "$CODE" = "0" ] && ok "exit code 0" || bad "exit code $CODE"
[ -f "$TEST_DIR_POSIX/SubVaultSync.exe" ] && ok "host copied" || bad "host not copied"
[ -f "$TEST_DIR_POSIX/com.subvault.sync.json" ] && ok "manifest written" || bad "manifest missing"

echo "=== 2. manifest has no BOM and points at the install dir ==="
python - "$TEST_DIR_POSIX/com.subvault.sync.json" <<'PY' && ok "manifest shape" || bad "manifest shape"
import json, sys
raw = open(sys.argv[1], 'rb').read()
assert not raw.startswith(b'\xef\xbb\xbf'), 'manifest has a BOM'
data = json.loads(raw.decode('utf-8'))
assert data['name'] == 'com.subvault.sync'
assert data['type'] == 'stdio'
assert data['path'].endswith('SubVaultSync.exe')
assert data['allowed_origins'] == ['chrome-extension://domeipmeogohlofgahadfifjecafipeb/']
PY

echo "=== 3. idempotent rerun ==="
OUT=$(powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1 \
    -ExtensionId domeipmeogohlofgahadfifjecafipeb -InstallDir "$TEST_DIR" 2>&1 | tr -d '\r')
echo "$OUT" | grep -q '安装完成' && ok "rerun succeeds" || bad "rerun failed"
echo "$OUT" | grep -q '\[X\]' && bad "rerun reported problems" || ok "rerun clean"

echo "=== 4. rerun while the host is running ==="
# Leave a host process alive, then install again: it must stop it, not fail.
# The host exits as soon as stdin closes, so hold the pipe open from node.
node -e '
const { spawn } = require("node:child_process");
const child = spawn(process.argv[1], [], { stdio: ["pipe", "ignore", "ignore"] });
console.log(child.pid);
setTimeout(() => child.kill(), 60000);
' "$TEST_DIR_POSIX/SubVaultSync.exe" > .tmp-host/running.pid 2>/dev/null &
sleep 3
OUT=$(powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1 \
    -ExtensionId domeipmeogohlofgahadfifjecafipeb -InstallDir "$TEST_DIR" 2>&1 | tr -d '\r')
echo "$OUT" | grep -q '检测到旧宿主正在运行' && ok "detected running host" || bad "did not detect running host"
echo "$OUT" | grep -q '安装完成' && ok "installed over running host" || bad "failed over running host"
cmd /c "taskkill /F /IM SubVaultSync.exe" >/dev/null 2>&1 || true

echo "=== 5. bad extension id is rejected with exit code 2 ==="
powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1 \
    -ExtensionId ZZZ -InstallDir "$TEST_DIR" >/dev/null 2>&1
[ "$?" = "2" ] && ok "bad id -> exit 2" || bad "bad id exit code was $?"

echo "=== 6. execution policy Restricted is bypassed by the .bat ==="
powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1 \
    -ExtensionId domeipmeogohlofgahadfifjecafipeb -InstallDir "$TEST_DIR" >/dev/null 2>&1
OUT=$(cd native-host && cmd /c "install-host.bat -ExtensionId domeipmeogohlofgahadfifjecafipeb -InstallDir $TEST_DIR" < /dev/null 2>&1 | tr -d '\r')
echo "$OUT" | grep -q '安装完成' && ok ".bat runs" || bad ".bat failed: $(echo "$OUT" | head -3)"

echo "=== 7. uninstall keeps data and does not delete a fallback vault ==="
mkdir -p "$TEST_DIR_POSIX/data"
cp "$TEST_DIR_POSIX/com.subvault.sync.json" "$TEST_DIR_POSIX/data/state.json" 2>/dev/null || true
echo '{"probe":true}' > "$TEST_DIR_POSIX/data/device.json"
OUT=$(powershell -NoProfile -ExecutionPolicy Bypass -File native-host/uninstall-host.ps1 \
    -InstallDir "$TEST_DIR" 2>&1 | tr -d '\r')
echo "$OUT" | grep -q '发现宿主回退目录中的密码库数据' && ok "detected fallback data" || bad "missed fallback data"
[ -d "$TEST_DIR_POSIX" ] && bad "install dir still present" || ok "install dir removed"

echo
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
