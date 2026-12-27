// 掃描 <video>/<source>、擷取縮圖與影片資訊(解析度/長度/標題),並回應背景查詢
const reported = new Map(); // url -> { thumb, fallback, duration, width, height }
const hooked = new WeakSet();

function absUrl(u) {
  if (!u) return '';
  try { return new URL(u, location.href).href; } catch { return ''; }
}

function captureFrame(video) {
  try {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (video.readyState < 2 || !vw || !vh) return { dataUrl: '', dark: true };
    const maxW = 160, maxH = 90;
    const scale = Math.min(maxW / vw, maxH / vh, 1);
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return { dataUrl: '', dark: true };
    ctx.drawImage(video, 0, 0, w, h);
    // 取樣幾個像素判斷是否為純黑開場畫面
    let sum = 0, cnt = 0;
    const img = ctx.getImageData(0, 0, w, h).data;
    const step = Math.max(4, Math.floor(img.length / 4 / 24)) * 4;
    for (let i = 0; i < img.length; i += step) {
      sum += (img[i] + img[i + 1] + img[i + 2]) / 3;
      cnt++;
    }
    const dark = cnt > 0 && (sum / cnt) < 12;
    const dataUrl = c.toDataURL('image/jpeg', 0.65);
    return { dataUrl: dataUrl.length <= 32000 ? dataUrl : '', dark };
  } catch {
    return { dataUrl: '', dark: true };
  }
}

function getPageThumb() {
  // 1. JSON-LD VideoObject thumbnailUrl
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(s.textContent);
      const list = Array.isArray(data) ? data : (data['@graph'] || [data]);
      for (const obj of list) {
        if (!obj || typeof obj !== 'object') continue;
        const t = obj.thumbnailUrl || obj.thumbnail?.contentUrl;
        const first = Array.isArray(t) ? t[0] : t;
        if (typeof first === 'string' && first) return absUrl(first);
      }
    } catch {}
  }
  // 2. OpenGraph / Twitter / image_src meta
  const sel = [
    'meta[property="og:image:secure_url"]',
    'meta[property="og:image"]',
    'meta[name="twitter:image"]',
    'meta[name="twitter:image:src"]',
    'link[rel="image_src"]'
  ];
  for (const q of sel) {
    const el = document.querySelector(q);
    const val = el?.getAttribute('content') || el?.getAttribute('href');
    if (val) return absUrl(val);
  }
  return '';
}

function metaFromVideo(v) {
  const poster = absUrl(v.getAttribute('poster') || v.poster);
  const { dataUrl, dark } = captureFrame(v);
  let thumb = '';
  if (dataUrl && (!dark || !poster)) thumb = dataUrl;
  else if (poster) thumb = poster;
  else if (dataUrl) thumb = dataUrl;

  const duration = Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0;
  const width = v.videoWidth || 0;
  const height = v.videoHeight || 0;
  const title = (v.getAttribute('title') || v.getAttribute('aria-label') || '').trim();
  return { thumb, thumbFallback: false, duration, width, height, title };
}

function findBestVideo(targetUrl) {
  const videos = [...document.querySelectorAll('video')];
  if (!videos.length) return null;
  if (targetUrl) {
    for (const v of videos) {
      if (absUrl(v.currentSrc) === targetUrl || absUrl(v.src) === targetUrl) return v;
      for (const s of v.querySelectorAll('source')) {
        if (absUrl(s.src) === targetUrl) return v;
      }
    }
  }
  // 依播放中 > 已解碼 > 可見面積排序
  let best = null, bestScore = -1;
  for (const v of videos) {
    const rect = v.getBoundingClientRect();
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);
    let score = 0;
    if (!v.paused && !v.ended) score += 10000;
    if (v.readyState >= 2 && v.videoWidth > 0) score += 1000;
    if (v.poster) score += 200;
    if (area > 0) score += Math.min(500, area / 1000);
    if (score > bestScore) { bestScore = score; best = v; }
  }
  return best;
}

function report(rawUrl, videoEl) {
  if (!rawUrl || rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) return;
  const url = absUrl(rawUrl);
  if (!url) return;
  const meta = videoEl ? metaFromVideo(videoEl) : { thumb: '', thumbFallback: false, duration: 0, width: 0, height: 0, title: '' };
  if (!meta.thumb) {
    const pt = getPageThumb();
    if (pt) { meta.thumb = pt; meta.thumbFallback = true; }
  }
  const prev = reported.get(url);
  const improved = !prev
    || (meta.thumb && (!prev.thumb || (prev.thumbFallback && !meta.thumbFallback)))
    || (meta.duration && !prev.duration)
    || (meta.height && !prev.height);
  if (!improved) return;
  reported.set(url, meta);
  chrome.runtime.sendMessage({ type: 'found', url, ...meta }).catch(() => {});
}

function hookVideo(v) {
  if (hooked.has(v)) return;
  hooked.add(v);
  const onReady = () => {
    report(v.currentSrc || v.src, v);
    v.querySelectorAll('source').forEach(s => report(s.src, v));
  };
  v.addEventListener('loadeddata', onReady);
  v.addEventListener('playing', onReady);
}

function scan() {
  document.querySelectorAll('video').forEach(v => {
    hookVideo(v);
    report(v.currentSrc || v.src, v);
    v.querySelectorAll('source').forEach(s => report(s.src, v));
  });
}

scan();
new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'get-media-meta') return;
  const v = findBestVideo(msg.url);
  const meta = v ? metaFromVideo(v) : { thumb: '', thumbFallback: false, duration: 0, width: 0, height: 0, title: '' };
  if (!meta.thumb) {
    const pt = getPageThumb();
    if (pt) { meta.thumb = pt; meta.thumbFallback = true; }
  }
  sendResponse(meta);
});
