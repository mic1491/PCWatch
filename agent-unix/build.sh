#!/bin/sh
# 編譯 macOS、Linux 學生端。用法：sh agent-unix/build.sh 0.9.32
# 要先裝 Go 1.22 以上；不用下載其他套件。改過 agent-unix/ 裡的程式才需要重編，而且版本號一定要換，學生端才會更新
set -e
[ -n "$1" ] || { echo '請加版本號，例如：sh agent-unix/build.sh 0.9.32'; exit 1; }
cd "$(dirname "$0")"; O=../server/agent-dist/unix; mkdir -p "$O"
for t in darwin-arm64 darwin-amd64 linux-amd64 linux-arm64; do
  CGO_ENABLED=0 GOOS=${t%-*} GOARCH=${t#*-} go build -trimpath -buildvcs=false -ldflags "-s -w -X main.Version=$1" -o "$O/pcwatch-agent-$t" .
done
echo "$1" > "$O/version.txt"; ls -l "$O"
