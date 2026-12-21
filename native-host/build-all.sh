#!/bin/bash
# Rebuild every host binary (C# + Go x5) and deploy the C# one to the
# locations the extension and installer expect.
set -e
cd "$(dirname "$0")/.."

bash native-host/build-csharp.sh

export PATH="$PWD/.tmp-go/extract/go/bin:$PATH"
# The Go toolchain wants native Windows paths for its caches.
export GOPATH="$(cygpath -w "$PWD/.tmp-go/gopath")"
export GOCACHE="$(cygpath -w "$PWD/.tmp-go/gocache")"
export GOTMPDIR="$(cygpath -w "$PWD/.tmp-go/tmp")"
mkdir -p .tmp-go/gopath .tmp-go/gocache .tmp-go/tmp

(
  cd native-host/go
  gofmt -l . 
  go vet ./...
  for target in windows/amd64 linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
    os="${target%/*}"
    arch="${target#*/}"
    out="../subvault-sync-$os-$arch"
    [ "$os" = "windows" ] && out="$out.exe"
    GOOS="$os" GOARCH="$arch" CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$out" .
    echo "built $out $(stat -c%s "$out")"
  done
)

mkdir -p dist/native-host
cp native-host/SubVaultSync.exe dist/native-host/SubVaultSync.exe
cp native-host/subvault-sync-windows-amd64.exe dist/native-host/subvault-sync-windows-amd64.exe
echo "deployed to dist/native-host"
