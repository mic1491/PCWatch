#!/bin/sh
# PCWatch 除錯（macOS、Linux）：只讀取狀態並傳回看板，不修改設定，不傳金鑰
main() {
  U='__POST__'; D=/opt/pcwatch; B=$D/pcwatch-agent; T=$(mktemp) || exit 1
  export LC_ALL=C
  a() { printf '%s：%s\n' "$1" "$2" | tee -a "$T"; }
  echo 'PCWatch 除錯，檢查中，約需 20 秒…'
  N=$(scutil --get ComputerName 2>/dev/null || uname -n)
  a 電腦名稱 "$N"
  [ "$(id -u)" = 0 ] && a 用系統管理員執行 是 || a 用系統管理員執行 '不是（請整行複製，包含 sudo）'
  if [ "$(uname -s)" = Darwin ]; then
    a 系統 "macOS $(sw_vers -productVersion) ($(sw_vers -buildVersion)) $(uname -m)"
    a 型號 "$(sysctl -n hw.model)"
    a 是否有管理軟體（MDM） "$(profiles status -type enrollment 2>&1 | tr '\n' ' ')"
    a 服務 "$(launchctl print system/com.pcwatch.agent 2>&1 | grep -E 'state =|last exit|runs =|Could not' | tr -s '\t ' ' ' | tr '\n' ';')"
    a 停用清單 "$(launchctl print-disabled system 2>/dev/null | grep pcwatch | tr -s '\t ' ' ')"
    a 程式簽章 "$(codesign -dv "$B" 2>&1 | grep -E 'Signature|not signed|No such' | tr '\n' ' ')"
    a 登入的使用者 "$(stat -f %Su /dev/console)"
  else
    a 系統 "$(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME") $(uname -r) $(uname -m)"
    a 服務 "$(systemctl show pcwatch-agent -p LoadState,ActiveState,SubState,NRestarts,ExecMainStatus 2>&1 | tr '\n' ' ')"
    a 登入的使用者 "$( (who; loginctl --no-legend list-sessions 2>/dev/null) | tr -s ' ' | tr '\n' ';')"
    a 顯示訊息的程式 "$(for x in zenity kdialog notify-send xdg-open; do command -v $x; done | tr '\n' ' ')"
    a SELinux "$(getenforce 2>/dev/null || echo 沒有)"
  fi
  a 現在時間 "$(date '+%Y-%m-%d %H:%M:%S %z')"
  [ -f "$B" ] && a 程式版本 "$("$B" version 2>&1)" || a 程式版本 '沒有安裝'
  I=$("$B" id 2>/dev/null); a 識別碼 "$I"
  if [ -r "$D/config.json" ]; then
    S=$(sed -n 's/.*"server":"\([^"]*\)".*/\1/p' "$D/config.json"); K=$(sed -n 's/.*"key":"\([^"]*\)".*/\1/p' "$D/config.json")
    a 設定的伺服器 "$S"
    c=$(curl -sk --noproxy '*' --max-time 10 -o /dev/null -w '%{http_code}' -H "X-Agent-Key: $K" "$S/api/agent/seen?id=$I")
    case "$c" in 200) a 用這個設定連伺服器 '成功，金鑰正確' ;; 401) a 用這個設定連伺服器 '金鑰不對，請重新安裝' ;; *) a 用這個設定連伺服器 "失敗（${c}）" ;; esac
  else a 設定檔 讀不到; fi
  { echo '--- 紀錄 ---'; tail -n 25 "$D/agent.log" 2>&1; } | tee -a "$T"
  [ "$(uname -s)" = Linux ] && { echo '--- 服務紀錄 ---'; journalctl -u pcwatch-agent -n 10 --no-pager 2>&1; } | tee -a "$T"
  c=$(curl -sk --noproxy '*' --max-time 20 -o /dev/null -w '%{http_code}' -H 'Content-Type: text/plain' -H "X-Id: $I" --data-binary @"$T" "$U")
  rm -f "$T"; echo
  [ "$c" = 200 ] && echo '已傳到看板的「除錯」頁' || echo "傳不出去（${c}），請把上面的內容貼到看板的便利貼"
}
main </dev/null
