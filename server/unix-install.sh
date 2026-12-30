#!/bin/sh
# PCWatch 學生端安裝（macOS、Linux）。由看板產生，兩小時內有效。整段讀完才執行，下載到一半斷線不會只裝一半
main() {
  S='__SERVER__'; C='__CODE__'; K='__KEY__'; P='__PIN__'
  D=/opt/pcwatch; B=$D/pcwatch-agent
  die() { echo; echo "安裝沒有完成：$1"; exit 1; }
  [ "$(id -u)" = 0 ] || die '要用系統管理員身分，請整行複製，包含 sudo'
  case "$(uname -s)" in Darwin) O=darwin ;; Linux) O=linux ;; *) die '不支援這個系統' ;; esac
  case "$(uname -m)" in arm64|aarch64) A=arm64 ;; x86_64|amd64) A=amd64 ;; *) die "不支援這種處理器（$(uname -m)）" ;; esac
  # 用 Rosetta 開的終端機會說自己是 Intel
  [ "$O" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && A=arm64
  if [ "$O" = linux ]; then
    [ -d /run/systemd/system ] || die '這個 Linux 沒有使用 systemd，目前不支援'
  else
    v=$(sw_vers -productVersion); [ "${v%%.*}" -ge 12 ] || die "macOS $v 太舊，需要 12 以上"
  fi
  echo "PCWatch 安裝中（$O ${A}）"
  mkdir -p "$D" || die "無法建立 $D"
  chown 0:0 "$D"; chmod 755 "$D"
  echo '  1/4 下載'
  curl -fsSk --noproxy '*' --max-time 300 "$S/i/$C/$O-$A" -o "$B.new" || die '下載失敗，網址可能過期了，請到看板重新複製'
  if command -v sha256sum >/dev/null; then h=$(sha256sum "$B.new"); else h=$(shasum -a 256 "$B.new"); fi
  case "$O-$A" in __SUMS__ esac
  [ "${h%% *}" = "$w" ] || { rm -f "$B.new"; die '下載的檔案不完整，請再試一次'; }
  chmod 755 "$B.new"; "$B.new" version >/dev/null || { rm -f "$B.new"; die '程式在這台不能執行'; }
  echo '  2/4 停止舊的'
  if [ "$O" = darwin ]; then launchctl bootout system/com.pcwatch.agent 2>/dev/null; sleep 1
  else systemctl stop pcwatch-agent 2>/dev/null; fi
  rm -f "$D/pending" "$D/bad-version" "$B.old"
  mv -f "$B.new" "$B" || die '無法寫入程式'
  ( umask 077; printf '{"server":"%s","key":"%s","pin":"%s"}\n' "$S" "$K" "$P" > "$D/config.json" ) || die '無法寫入設定'
  chmod 600 "$D/config.json"
  echo '  3/4 設定開機自動啟動'
  if [ "$O" = darwin ]; then
    F=/Library/LaunchDaemons/com.pcwatch.agent.plist
    cat > "$F" <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.pcwatch.agent</string>
<key>ProgramArguments</key><array><string>/opt/pcwatch/pcwatch-agent</string><string>run</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>AbandonProcessGroup</key><true/>
</dict></plist>
X
    chown 0:0 "$F"; chmod 644 "$F"
    launchctl enable system/com.pcwatch.agent 2>/dev/null
    launchctl bootstrap system "$F" || { sleep 3; launchctl bootstrap system "$F" || die 'macOS 不讓它啟動，請到「系統設定 › 一般 › 登入項目」看有沒有被關掉'; }
  else
    F=/etc/systemd/system/pcwatch-agent.service
    cat > "$F" <<'X'
[Unit]
Description=PCWatch agent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/opt/pcwatch/pcwatch-agent run
Restart=always
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
X
    chmod 644 "$F"; command -v restorecon >/dev/null && restorecon -R "$D" "$F" 2>/dev/null
    systemctl daemon-reload && systemctl enable pcwatch-agent 2>/dev/null && systemctl restart pcwatch-agent || die '服務無法啟動'
  fi
  echo '  4/4 確認看板收得到'
  I=$("$B" id); n=0
  while [ $n -lt 30 ]; do
    r=$(curl -fsk --noproxy '*' --max-time 5 -H "X-Agent-Key: $K" "$S/api/agent/seen?id=$I" 2>/dev/null)
    case "$r" in *'"seen":true'*) echo; echo '安裝完成，看板上已經看得到這台電腦。'; exit 0 ;; esac
    n=$((n+1)); sleep 2
  done
  echo; echo '程式裝好了，但看板還沒收到這台。最近的紀錄：'; tail -n 5 "$D/agent.log" 2>/dev/null
  echo '請到看板的「除錯」頁，複製 Mac／Linux 的指令在這台執行。'; exit 1
}
main </dev/null
