// 掃描 <video>/<source>,並監看動態新增的節點
const seen = new Set();
function report(url) {
  if (!url || url.startsWith('blob:') || url.startsWith('data:') || seen.has(url)) return;
  seen.add(url);
  chrome.runtime.sendMessage({ type: 'found', url: new URL(url, location.href).href });
}
function scan() {
  document.querySelectorAll('video, video source').forEach(el => report(el.currentSrc || el.src));
}
scan();
new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
