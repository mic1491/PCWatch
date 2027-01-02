#!/bin/sh
# PCWatch 伺服器：Linux、macOS 的安裝與管理
#   安裝：curl -fsSL https://raw.githubusercontent.com/mic1491/PCWatch/main/server/install-unix.sh | sudo sh
#   之後用 pcwatch-server 管理：status、update、rollback、restart、password、log、uninstall
# 整段讀完才執行，下載到一半斷線不會只裝一半
D=/opt/pcwatch-server; S=$D/server; N=$D/node/bin/node; LD=/Library/LaunchDaemons
REPO=${PCWATCH_REPO:-mic1491/PCWatch}
URL=${PCWATCH_URL:-https://github.com/$REPO/archive/refs/heads/main.tar.gz}
NODE_DIST=https://nodejs.org/dist/latest-v22.x

die() { echo; echo "沒有完成：$1" >&2; exit 1; }
need_root() { [ "$(id -u)" = 0 ] || die '要用系統管理員身分，請在最前面加 sudo'; }
platform() {
  case "$(uname -s)" in Darwin) O=darwin; U=_pcwatch ;; Linux) O=linux; U=pcwatch ;; *) die '不支援這個系統，Windows 請用「伺服器一鍵安裝.bat」' ;; esac
  case "$(uname -m)" in arm64|aarch64) A=arm64 ;; x86_64|amd64) A=x64 ;; *) die "不支援這種處理器（$(uname -m)）" ;; esac
  if [ "$O" = darwin ]; then [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && A=arm64
  else [ -d /run/systemd/system ] || die '這個 Linux 沒有使用 systemd，請改用 Docker 版'; fi
  return 0
}
get() { if command -v curl >/dev/null; then curl -fsSL --retry 3 --max-time 600 "$1" -o "$2"; elif command -v wget >/dev/null; then wget -qO "$2" "$1"; else die '需要 curl 或 wget，請先安裝其中一個'; fi; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
as_user() { if [ "$O" = darwin ]; then sudo -u "$U" "$@"; else runuser -u "$U" -- "$@"; fi; }
port() { "$N" -p "JSON.parse(require('fs').readFileSync('$S/data/config.json','utf8')).port||8787" 2>/dev/null || echo 8787; }
ips() { if [ "$O" = darwin ]; then ifconfig | awk '/inet /&&$2!~/^127\./{print $2}'; else ip -4 -o addr show scope global | awk '$2!~/^(docker|br-|veth|virbr)/{split($4,a,"/");print a[1]}'; fi; }

svc_stop() { if [ "$O" = darwin ]; then launchctl bootout system/com.pcwatch.server 2>/dev/null; sleep 2; else systemctl stop pcwatch-server 2>/dev/null; fi; return 0; }
svc_start() {
  if [ "$O" = darwin ]; then
    launchctl enable system/com.pcwatch.server 2>/dev/null; i=0
    while [ $i -lt 5 ]; do launchctl bootstrap system $LD/com.pcwatch.server.plist 2>/dev/null; launchctl print system/com.pcwatch.server >/dev/null 2>&1 && return 0; i=$((i+1)); sleep 3; done; return 1
  else systemctl start pcwatch-server; fi
}

make_user() {
  if [ "$O" = linux ]; then
    id "$U" >/dev/null 2>&1 && return 0
    G=/usr/sbin/nologin; [ -x $G ] || G=/sbin/nologin; [ -x $G ] || G=/bin/false
    useradd --system --user-group --no-create-home --home-dir "$D" --shell "$G" "$U" || die '建立專用帳號失敗'
  else
    dscl . -read "/Users/$U" >/dev/null 2>&1 && return 0
    i=300; while dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx $i || dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx $i; do i=$((i+1)); [ $i -lt 400 ] || die '找不到可用的帳號編號'; done
    { dscl . -create "/Groups/$U" && dscl . -create "/Groups/$U" PrimaryGroupID $i && dscl . -create "/Users/$U" && dscl . -create "/Users/$U" UniqueID $i \
      && dscl . -create "/Users/$U" PrimaryGroupID $i && dscl . -create "/Users/$U" UserShell /usr/bin/false && dscl . -create "/Users/$U" NFSHomeDirectory /var/empty \
      && dscl . -create "/Users/$U" RealName 'PCWatch Server' && dscl . -create "/Users/$U" IsHidden 1; } || die '建立專用帳號失敗'
  fi
}

# 自己帶一份 Node.js，不動系統裡原本的。下載後核對官方的檢查碼
install_node() {
  get "$NODE_DIST/SHASUMS256.txt" "$T/sums" || die '連不到 nodejs.org，請檢查網路'
  L=$(grep "node-v[0-9.]*-$O-$A\.tar\.gz\$" "$T/sums" | head -n 1); H=${L%% *}; F=${L##* }; [ -n "$F" ] || die '找不到適合這台的 Node.js'
  get "$NODE_DIST/$F" "$T/node.tgz" || die '下載 Node.js 失敗'
  [ "$(sha "$T/node.tgz")" = "$H" ] || die 'Node.js 檔案不完整，請再試一次'
  mkdir "$T/node" && tar -xzf "$T/node.tgz" --no-same-owner -C "$T/node" --strip-components 1 || die 'Node.js 解壓縮失敗'
  "$T/node/bin/node" -v >/dev/null 2>&1 || die 'Node.js 在這台不能執行，系統可能太舊'
  rm -rf "$D/node.old"; [ -d "$D/node" ] && mv "$D/node" "$D/node.old"; mv "$T/node" "$D/node" || die '無法放入 Node.js'; rm -rf "$D/node.old"
}

plist() { # 名稱、其他設定、程式與參數
  L=$1; X=$2; shift 2
  { echo '<?xml version="1.0" encoding="UTF-8"?>'; echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo "<plist version=\"1.0\"><dict><key>Label</key><string>$L</string><key>ProgramArguments</key><array>"
    for a in "$@"; do echo "<string>$a</string>"; done; echo "</array>$X</dict></plist>"; } > "$LD/$L.plist"
  chown 0:0 "$LD/$L.plist"; chmod 644 "$LD/$L.plist"
}
services() {
  if [ "$O" = darwin ]; then
    plist com.pcwatch.server "<key>UserName</key><string>$U</string><key>GroupName</key><string>$U</string><key>WorkingDirectory</key><string>$S</string><key>EnvironmentVariables</key><dict><key>PCWATCH_RUN</key><string>service</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer><key>StandardOutPath</key><string>$S/data/server.log</string><key>StandardErrorPath</key><string>$S/data/server.log</string><key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>8192</integer></dict>" "$N" "$S/run.js"
    plist com.pcwatch.server.update "<key>QueueDirectories</key><array><string>$D/req</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" "$N" "$S/update-unix.js" --auto
    launchctl bootout system/com.pcwatch.server.update 2>/dev/null; sleep 1; launchctl enable system/com.pcwatch.server.update 2>/dev/null
    launchctl bootstrap system $LD/com.pcwatch.server.update.plist || die '更新服務設定失敗'
  else
    cat > /etc/systemd/system/pcwatch-server.service <<X
[Unit]
Description=PCWatch server
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=$U
Group=$U
Environment=PCWATCH_RUN=service
WorkingDirectory=$S
ExecStartPre=-+$N $S/update-unix.js --repair
ExecStart=$N $S/run.js
Restart=always
RestartSec=3
TimeoutStopSec=20
LimitNOFILE=65536
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$S/data $D/req
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
X
    cat > /etc/systemd/system/pcwatch-server-update.service <<X
[Unit]
Description=PCWatch server update

[Service]
Type=oneshot
ExecStart=$N $S/update-unix.js --auto
ExecStopPost=-$N $S/update-unix.js --auto
TimeoutStartSec=20min
X
    cat > /etc/systemd/system/pcwatch-server-update.path <<X
[Unit]
Description=PCWatch server update request

[Path]
DirectoryNotEmpty=$D/req

[Install]
WantedBy=multi-user.target
X
    chmod 644 /etc/systemd/system/pcwatch-server*; command -v restorecon >/dev/null && restorecon -R "$D" /etc/systemd/system 2>/dev/null
    systemctl daemon-reload && systemctl enable pcwatch-server pcwatch-server-update.path 2>/dev/null && systemctl restart pcwatch-server-update.path || die '系統服務設定失敗'
  fi
  mkdir -p /usr/local/bin; printf '#!/bin/sh\nexec sh %s/install-unix.sh "$@"\n' "$S" > /usr/local/bin/pcwatch-server; chmod 755 /usr/local/bin/pcwatch-server
}
open_port() {
  P=$(port)
  if [ "$O" = linux ]; then
    if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then ufw allow "$P/tcp" >/dev/null && echo "     已在防火牆（ufw）開放 $P"; fi
    if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd -q --permanent --add-port="$P/tcp" && firewall-cmd -q --reload && echo "     已在防火牆（firewalld）開放 $P"; fi
  fi
  return 0
}
show() {
  P=$(port); echo '  看板網址：'; for i in $(ips); do echo "    http://$i:$P"; done
  [ "$(date +%z)" = +0000 ] && echo '  注意：這台的時區是 UTC，排程時間會不對。請改成台北時間後重開：sudo timedatectl set-timezone Asia/Taipei'
  if [ "$O" = darwin ]; then pmset -g 2>/dev/null | awk '$1=="sleep"&&$2!="0"{print "  注意：這台 Mac 閒置會睡眠，睡著時看板會打不開。請到「系統設定 › 能源」開啟「顯示器關閉時避免自動進入睡眠」"}'; fi
  return 0
}

do_install() {
  need_root; platform; command -v tar >/dev/null || die '需要 tar，請先安裝'
  echo "PCWatch 伺服器安裝中（$O ${A}）"
  mkdir -p "$D" || die "無法建立 $D"; chown 0:0 "$D"; chmod 755 "$D"
  T=$D/setup.$$; rm -rf "$D"/setup.*; mkdir "$T"; trap 'rm -rf "$T"' EXIT
  echo '  1/4 準備 Node.js'; install_node
  printf '{"repo":"%s","url":"%s"}\n' "$REPO" "$URL" > "$D/update.json"; chmod 644 "$D/update.json"
  make_user; mkdir -p "$D/req"; chown "$U:$U" "$D/req"; chmod 700 "$D/req"
  PW=''
  if [ -f "$S/server.js" ] && [ -f "$S/data/config.json" ]; then
    echo '  2/4 已經裝過，保留原本的資料，更新程式'; echo '  3/4 設定開機自動執行'; services
    "$N" "$S/update-unix.js" update || die '更新沒有成功，原本的版本還在。原因寫在上面'
  else
    echo '  2/4 下載 PCWatch'
    get "$URL" "$T/p.tgz" || die '下載失敗，請檢查網路'
    mkdir "$T/x" && tar -xzf "$T/p.tgz" --no-same-owner -C "$T/x" || die '解壓縮失敗，請再試一次'
    X=$(ls -d "$T"/x/*/server 2>/dev/null | head -n 1); [ -f "$X/run.js" ] || die '下載的版本不支援 Linux、macOS'
    rm -rf "$X/data"; chown -R 0:0 "$X"; chmod -R u=rwX,go=rX "$X"
    if [ -d "$S/data" ]; then mv "$S/data" "$X/data"; fi
    rm -rf "$S"; mv "$X" "$S" || die '無法放入程式'
    mkdir -p "$S/data"; chown -R "$U:$U" "$S/data"; chmod 700 "$S/data"
    cd "$S" || die '無法進入程式資料夾'
    PW=$(as_user "$N" "$S/server.js" --set-password random:12 | sed -n 's/^管理密碼已設定為：//p'); [ -n "$PW" ] || die '建立設定失敗'
    echo '  3/4 設定開機自動執行'; services
    svc_start || die '服務啟動不了，請執行 sudo pcwatch-server log 看原因'
  fi
  open_port
  echo '  4/4 確認看板打得開'
  "$N" "$S/health.js" 60 >/dev/null || die '裝好了，但看板沒有回應，請執行 sudo pcwatch-server log 看原因'
  echo; echo "安裝完成，版本 $(head -n 1 "$S/agent-dist/version.txt")"; show
  if [ -n "$PW" ]; then echo '  登入帳號：admin'; echo "  管理密碼：$PW"; echo '  （密碼只會顯示這一次，請記下來）'; fi
  echo '  之後可以用：sudo pcwatch-server status｜update｜rollback｜restart｜password｜log｜uninstall'
}
do_uninstall() {
  need_root; platform; [ -d "$S" ] || die '這台沒有安裝'
  svc_stop
  if [ "$O" = darwin ]; then launchctl bootout system/com.pcwatch.server.update 2>/dev/null; rm -f $LD/com.pcwatch.server.plist $LD/com.pcwatch.server.update.plist
  else systemctl disable --now pcwatch-server pcwatch-server-update.path 2>/dev/null; rm -f /etc/systemd/system/pcwatch-server.service /etc/systemd/system/pcwatch-server-update.service /etc/systemd/system/pcwatch-server-update.path; systemctl daemon-reload; fi
  K=/opt/pcwatch-server-data-$(date +%Y%m%d-%H%M%S); mv "$S/data" "$K" || die '資料搬不出來，先不移除程式'
  chown -R 0:0 "$K"; chmod 700 "$K"
  rm -rf "$D" /usr/local/bin/pcwatch-server
  if [ "$O" = darwin ]; then dscl . -delete "/Users/$U" 2>/dev/null; dscl . -delete "/Groups/$U" 2>/dev/null; else userdel "$U" 2>/dev/null; fi
  echo "已移除。資料沒有刪除，保留在 $K"; echo '確定不要時，再自己刪掉那個資料夾。防火牆開過的埠沒有關。'
}
main() {
  umask 022; c=${1:-}
  [ -n "$c" ] || { if [ "$0" = "$S/install-unix.sh" ]; then c=help; else c=install; fi; }
  case "$c" in
    install) do_install ;;
    uninstall) do_uninstall ;;
    update|rollback) need_root; "$N" "$S/update-unix.js" "$c" ;;
    restart) need_root; platform; svc_stop; svc_start && "$N" "$S/health.js" 60 >/dev/null && echo '已重新啟動' || die '啟動不了，請看 sudo pcwatch-server log' ;;
    status) need_root; platform; r=$("$N" "$S/health.js" 5) && echo "運作中，版本 $(head -n 1 "$S/agent-dist/version.txt")" || echo "沒有在運作：$r"; show ;;
    password) need_root; platform; cd "$S" && as_user "$N" "$S/server.js" --set-password "random:12" ;;
    log) need_root; platform; if [ "$O" = darwin ]; then tail -n 60 "$S/data/server.log"; else journalctl -u pcwatch-server -n 60 --no-pager; fi; echo '--- 更新紀錄'; tail -n 20 "$D/update.log" 2>/dev/null; return 0 ;;
    *) echo '用法：sudo pcwatch-server status｜update｜rollback｜restart｜password｜log｜uninstall' ;;
  esac
}
main "$@" </dev/null
