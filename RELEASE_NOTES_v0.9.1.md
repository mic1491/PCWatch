# PCWatch v0.9.1-beta

電腦教室監控／遠端管理系統。此版重點：**學生端安裝更省事、UltraVNC 內建離線安裝**。

## 這個 Release 怎麼用（整套，下載一個檔就全有）
- 下方 **Source code (zip)** = 完整專案（伺服器 + 學生端 + 內建官方 UltraVNC）。
- 伺服器端：解壓後進 `server/`，雙擊 `伺服器一鍵安裝.bat`（自動裝 Node、設管理密碼、開機自啟）。
- 學生端：伺服器裝好後，開看板 →「安裝說明」→「下載學生端安裝包」，那個 zip 會**自動填好**你伺服器的網址與金鑰，解壓雙擊 `安裝.bat` 即可。
- 附件 `PCWatch學生端-離線包-含UltraVNC.zip` 是**通用離線學生包**（含 UltraVNC），需自己把 `設定範例.txt` 改名 `設定.txt` 填網址金鑰；一般建議直接從看板下載那份比較省事。

## 本版新增
- **學生端一鍵下載安裝包**：看板直接下載 zip（含 agent + 設定.txt + UltraVNC），解壓雙擊 `安裝.bat`。
- **內建官方 UltraVNC 1.8.3.2**：學生端離線安裝遠端控制，不需 winget、不用上網。
- **修正 設定.txt 伺服器 IP**：改用瀏覽器實際連進來的位址，多網卡不再抓錯。

## 升級既有伺服器
看板「安裝說明」按一鍵更新，或在伺服器雙擊 `server\更新.bat`。設定與紀錄全部保留。

> ⚠️ beta：Windows 實機安裝請依 `TESTING.md` 與 Issue #1 逐項驗證。

## 發布步驟（給自己備忘）
1. github.com/mic1491/PCWatch → Releases → Draft a new release
2. Choose a tag → 輸入 `v0.9.1-beta` → Create new tag on publish
3. Title：`PCWatch v0.9.1-beta`；內文貼本檔「# 標題」以下到「## 發布步驟」以上的內容
4. 把 `PCWatch學生端-離線包-含UltraVNC.zip` 拖進附件
5. 勾 Set as a pre-release → Publish release
