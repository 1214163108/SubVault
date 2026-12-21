#!/bin/bash
# Rebuild the C# native messaging host. The host binary must not be running
# (Chrome keeps it alive while an extension page holds the port).
set -e
cd "$(dirname "$0")/.."
CSC="/c/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe"
# csc.exe is a native Windows binary: give it Windows paths, not MSYS ones.
OUT="$(cygpath -w "$PWD/native-host/SubVaultSync.exe")"
SRC="$(cygpath -w "$PWD/native-host/SubVaultSync.cs")"

cmd //c "taskkill /F /IM SubVaultSync.exe" >/dev/null 2>&1 || true

"$CSC" /nologo /codepage:65001 /target:exe "/out:$OUT" \
    /reference:System.Web.Extensions.dll \
    /reference:System.Security.dll \
    "$SRC"

ls -la native-host/SubVaultSync.exe
