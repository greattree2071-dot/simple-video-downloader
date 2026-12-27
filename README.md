# Simple Video Downloader (MV3)

## 載入
chrome://extensions → 開發人員模式 → 載入未封裝項目 → 選此資料夾,記下擴充功能 ID。

## Native Host (ffmpeg,選用但建議)
1. 安裝 ffmpeg 與 Python 3,確認 `ffmpeg` 在 PATH。
2. `python3 native/install.py <擴充功能ID> [chrome|chromium|edge|brave]`
3. 選項頁按「測試 Native Host」。

## 功能
- 偵測 mp4/webm/HLS/DASH (`webRequest` + content script),支援網域黑名單
- 直接點選網頁影片:在 popup 點「點選影片」後,可直接於網頁(含 iframe 與播放器遮罩層下)框選 `<video>` 元素,彈出確認卡片選畫質/格式並背景下載
- 縮圖預覽與資訊辨識:直接檔案以 `<video>` 即時預覽畫面,HLS/DASH 依對應 frame 擷取播放畫面、`poster` 或 `og:image`/JSON-LD 縮圖,並疊加格式、解析度與片長標籤
- 畫質選擇、格式 (`mp4`/`mkv`/`mp3`,後兩者需 native)、檔名範本、下載路徑設定（相對子資料夾支援 `{host}`/`{date}`、每次詢問存檔位置 `Save As`、Native Host 自訂任意完整路徑與資料夾選擇器）
- 背景下載與 Popup 內嵌進度:不跳出新分頁,下載任務透過 `background.js` 與隱藏的 `offscreen.html` 在背景執行,進度與紀錄整合在擴充功能圖示的「下載任務」頁籤與 icon badge 上,支援取消與開啟資料夾
- Native:ffmpeg 直接處理 HLS/DASH/fMP4,自動合併音視訊
- 純 JS 備援:HLS (含 AES-128、fMP4 `EXT-X-MAP`)、DASH (`SegmentTemplate`/`Timeline`/`List`/`BaseURL`;音視訊分檔輸出)

## 限制
不支援 DRM、直播、多 Period DASH、blob/MSE 串流。DASH 在 native 模式依 MPD 順序選畫質(盡力而為)。請僅下載你有權下載的內容。
