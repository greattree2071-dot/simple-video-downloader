# Simple Video Downloader (MV3)
## 載入
chrome://extensions → 開發人員模式 → 載入未封裝項目 → 選此資料夾,記下擴充功能 ID。

## Native Host(ffmpeg,選用但建議)
1. 安裝 ffmpeg 與 Python 3,確認 `ffmpeg` 在 PATH。
2. `python3 native/install.py <擴充功能ID> [chrome|chromium|edge|brave]`
3. 選項頁按「測試 Native Host」。

## 功能
- 偵測 mp4/webm/HLS/DASH(webRequest + content script),黑名單網域
- 畫質選擇、格式(mp4/mkv/mp3,後兩者需 native)、檔名範本、子資料夾、並行數
- Native:ffmpeg 直接處理 HLS/DASH/fMP4,自動合併音視訊
- 純 JS 備援:HLS(含 AES-128、fMP4 EXT-X-MAP)、DASH(SegmentTemplate/Timeline/List/BaseURL;音視訊分檔輸出)

## 限制
不支援 DRM、直播、多 Period DASH、blob/MSE 串流。DASH 在 native 模式依 MPD 順序選畫質(盡力而為)。請僅下載你有權下載的內容。
