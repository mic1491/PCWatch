# 第三方元件

本專案用到的第三方元件與授權：

## noVNC
- 檔案：`server/public/novnc.js`（用 esbuild 打包的單檔版本）
- 來源：https://github.com/novnc/noVNC
- 授權：MPL-2.0（Mozilla Public License 2.0）
- 說明：遠端控制(`remote.html`)的網頁端 VNC 用戶端。原始碼可在上述專案取得；
  如要重新產生這個打包檔：`npx esbuild <novnc>/lib/rfb.js --bundle --format=esm --outfile=novnc.js`

## three.js
- 檔案：`server/public/three.js`（0.188.0，用 esbuild 打包，只留登入動畫用到的部分）
- 來源：https://github.com/mrdoob/three.js
- 授權：MIT，Copyright © 2010-2026 three.js authors
- 說明：登入畫面終端機的 3D 打字動畫（`server/public/login-term.js`）。由自己的伺服器提供，不連外網。
- 重新產生：`npm pack three`，寫一個 `entry.js` 從 `three.module.js` 匯出 `login-term.js` 用到的類別，再執行 `npx esbuild entry.js --bundle --minify --format=esm --outfile=three.js`

## UltraVNC（內含官方安裝檔）
- 檔案：`server/agent-dist/UltraVNC_setup.exe`（官方 UltraVNC 1.8.3.2 x64 安裝檔，未修改）
- 來源：https://uvnc.com
- 授權：GPL。本專案依 GPL 原樣轉散布此官方安裝檔；對應原始碼可向 UltraVNC（uvnc.com）取得。
- 說明：伺服器產生學生安裝包時會一併放入，讓電腦端離線安裝 UltraVNC Server（不需 winget／不需上網）。
  管理者可在看板「安裝說明」上傳自訂版本覆蓋（存 `server/data/vnc/`，不進 repo）；移除覆蓋後回到此隨附版。
- 更新版本：把新的官方 `UltraVNC_x.x.x_Setup.exe` 覆蓋成 `server/agent-dist/UltraVNC_setup.exe` 並 commit 即可。

## Node.js / PowerShell
- 伺服器只用 Node.js 內建模組，沒有 npm 相依套件。
- 電腦端用 Windows 內建的 PowerShell。
