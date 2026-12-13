# 第三方元件

本專案用到的第三方元件與授權：

## noVNC
- 檔案：`server/public/novnc.js`（用 esbuild 打包的單檔版本）
- 來源：https://github.com/novnc/noVNC
- 授權：MPL-2.0（Mozilla Public License 2.0）
- 說明：遠端控制(`remote.html`)的網頁端 VNC 用戶端。原始碼可在上述專案取得；
  如要重新產生這個打包檔：`npx esbuild <novnc>/lib/rfb.js --bundle --format=esm --outfile=novnc.js`

## UltraVNC（非內含）
- 本專案「沒有」內含 UltraVNC，只提供安裝/設定腳本 `extras/setup-ultravnc.ps1`。
- UltraVNC 由使用者自行從 https://uvnc.com 下載，授權為 GPL。

## Node.js / PowerShell
- 伺服器只用 Node.js 內建模組，沒有 npm 相依套件。
- 電腦端用 Windows 內建的 PowerShell。
