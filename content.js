// 掃描 <video>/<source>、擷取縮圖與影片資訊、並提供「直接點選網頁影片元素」模式
const reported = new Map(); // url -> { thumb, thumbFallback, duration, width, height }
const hooked = new WeakSet();

function absUrl(u) {
  if (!u) return '';
  try { return new URL(u, location.href).href; } catch { return ''; }
}

function fmtDur(sec) {
  sec = Math.round(sec || 0);
  if (!sec || !Number.isFinite(sec)) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function allVideos(root = document) {
  const out = [...root.querySelectorAll('video')];
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot) out.push(...allVideos(el.shadowRoot));
  }
  return out;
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

const GENERIC_VIDEO_LABEL = /^(video(\s+player)?|html5\s+video|youtube\s+video\s+player|影片播放器|youtube\s*影片播放器|视频播放器|媒體播放器|player)$/i;

function getPageTitle() {
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(s.textContent);
      const list = Array.isArray(data) ? data : (data['@graph'] || [data]);
      for (const obj of list) {
        if (!obj || typeof obj !== 'object') continue;
        const type = String(obj['@type'] || '');
        if (/VideoObject/i.test(type) && typeof obj.name === 'string' && obj.name.trim()) {
          return obj.name.trim();
        }
      }
    } catch {}
  }
  for (const q of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
    const val = document.querySelector(q)?.getAttribute('content')?.trim();
    if (val) return val;
  }
  return (document.title || '')
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*[-–—|]\s*(YouTube|Vimeo|Bilibili|哔哩哔哩.*|Twitch)\s*$/i, '')
    .trim();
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
  let title = (v.getAttribute('title') || v.getAttribute('aria-label') || '').trim();
  if (GENERIC_VIDEO_LABEL.test(title)) title = '';
  return { thumb, thumbFallback: false, duration, width, height, title, pageTitle: getPageTitle() };
}

function findBestVideo(targetUrl) {
  const videos = allVideos();
  if (!videos.length) return null;
  if (targetUrl) {
    for (const v of videos) {
      if (absUrl(v.currentSrc) === targetUrl || absUrl(v.src) === targetUrl) return v;
      for (const s of v.querySelectorAll('source')) {
        if (absUrl(s.src) === targetUrl) return v;
      }
    }
  }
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
  allVideos().forEach(v => {
    hookVideo(v);
    report(v.currentSrc || v.src, v);
    v.querySelectorAll('source').forEach(s => report(s.src, v));
  });
}

scan();
new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });

// ---------- 網頁影片元素點選 (Picker) 與 Shadow DOM UI ----------
let pickerActive = false;
let hoveredVideo = null;
let uiHost = null;
let uiShadow = null;
let hlBox = null;
let hlTag = null;
let bannerEl = null;
let bannerMsg = null;
let modalEl = null;
let toastEl = null;
let toastTimer = null;

function ensureUi() {
  if (uiHost && uiHost.isConnected) return;
  uiHost = document.createElement('div');
  uiHost.id = 'svd-picker-host';
  uiHost.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  uiShadow = uiHost.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .hl { position: fixed; border: 3px solid #1a73e8; background: rgba(26, 115, 232, 0.16); border-radius: 6px; pointer-events: none; box-shadow: 0 0 0 2px rgba(255,255,255,0.75); transition: all 60ms ease-out; display: none; }
    .hl-tag { position: absolute; top: 6px; left: 6px; background: #1a73e8; color: #fff; font-size: 12px; font-weight: 600; padding: 3px 8px; border-radius: 4px; box-shadow: 0 2px 6px rgba(0,0,0,0.3); white-space: nowrap; }
    .banner { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); background: rgba(24, 26, 31, 0.94); color: #fff; padding: 8px 14px; border-radius: 999px; display: flex; align-items: center; gap: 10px; font-size: 13px; box-shadow: 0 6px 20px rgba(0,0,0,0.32); pointer-events: auto; }
    .banner button { border: none; background: rgba(255,255,255,0.18); color: #fff; border-radius: 999px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
    .banner button:hover { background: rgba(255,255,255,0.28); }
    .modal { position: fixed; top: 18px; right: 18px; width: 360px; max-width: calc(100vw - 36px); background: #fff; color: #222; border-radius: 10px; box-shadow: 0 12px 34px rgba(0,0,0,0.28); border: 1px solid #ddd; overflow: hidden; pointer-events: auto; font-size: 13px; }
    .m-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: #f8f9fa; border-bottom: 1px solid #e5e5e5; font-weight: 600; }
    .m-close { border: none; background: none; font-size: 18px; line-height: 1; color: #666; cursor: pointer; padding: 0 4px; }
    .m-body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .m-preview { display: flex; gap: 10px; align-items: flex-start; }
    .m-thumb { position: relative; width: 112px; height: 63px; flex-shrink: 0; border-radius: 6px; overflow: hidden; background: #181a1f; display: flex; align-items: center; justify-content: center; }
    .m-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .m-thumb svg { width: 24px; height: 24px; opacity: 0.45; }
    .m-badge { position: absolute; bottom: 3px; right: 3px; background: rgba(0,0,0,0.75); color: #fff; font-size: 10px; padding: 1px 4px; border-radius: 3px; font-weight: 600; }
    .m-info { flex: 1; min-width: 0; }
    .m-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; word-break: break-word; }
    .m-sub { color: #666; font-size: 11px; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .m-field { display: flex; flex-direction: column; gap: 3px; }
    .m-field label { font-size: 11px; color: #555; font-weight: 600; }
    .m-row { display: flex; gap: 8px; }
    .m-row > * { flex: 1; min-width: 0; }
    select { width: 100%; padding: 5px 6px; border: 1px solid #ccc; border-radius: 5px; font: 12px sans-serif; background: #fff; color: #222; }
    .m-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
    .btn { border: 1px solid #ccc; background: #fff; color: #333; padding: 6px 12px; border-radius: 6px; font-size: 12.5px; cursor: pointer; }
    .btn:hover { background: #f2f2f2; }
    .btn-primary { border-color: #1a73e8; background: #1a73e8; color: #fff; font-weight: 600; }
    .btn-primary:hover { background: #155ec2; }
    .btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }
    .hint { color: #555; line-height: 1.5; }
    .toast { position: fixed; top: 18px; right: 18px; background: rgba(24, 26, 31, 0.94); color: #fff; padding: 10px 14px; border-radius: 8px; font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,0.28); pointer-events: auto; }
  `;
  uiShadow.append(style);
  (document.documentElement || document.body).append(uiHost);
}

function cleanupHostIfIdle() {
  if (!pickerActive && !modalEl && !toastEl && uiHost) {
    uiHost.remove();
    uiHost = null;
    uiShadow = null;
  }
}

function videoAtPoint(x, y) {
  const candidates = [];
  for (const v of allVideos()) {
    const r = v.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) continue;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      candidates.push({ v, area: r.width * r.height, playing: !v.paused && !v.ended });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.playing - a.playing) || (a.area - b.area));
  return candidates[0].v;
}

function renderHighlight(v) {
  if (!hlBox) return;
  if (!v || !v.isConnected) {
    hlBox.style.display = 'none';
    return;
  }
  const r = v.getBoundingClientRect();
  if (r.width < 10 || r.height < 10) {
    hlBox.style.display = 'none';
    return;
  }
  hlBox.style.display = 'block';
  hlBox.style.left = r.left + 'px';
  hlBox.style.top = r.top + 'px';
  hlBox.style.width = r.width + 'px';
  hlBox.style.height = r.height + 'px';
  const parts = [];
  if (v.videoHeight) parts.push(v.videoHeight + 'p');
  const dur = fmtDur(v.duration);
  if (dur) parts.push(dur);
  parts.push('點擊選取此影片');
  hlTag.textContent = parts.join(' · ');
}

function isOwnEvent(e) {
  return uiHost && e.composedPath().includes(uiHost);
}

function onPickerMove(e) {
  if (!pickerActive) return;
  if (isOwnEvent(e)) {
    hoveredVideo = null;
    renderHighlight(null);
    return;
  }
  hoveredVideo = videoAtPoint(e.clientX, e.clientY);
  renderHighlight(hoveredVideo);
}

function onPickerScroll() {
  if (pickerActive && hoveredVideo) renderHighlight(hoveredVideo);
}

function onPickerBlock(e) {
  if (!pickerActive || isOwnEvent(e)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

function onPickerClick(e) {
  if (!pickerActive || isOwnEvent(e)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const v = videoAtPoint(e.clientX, e.clientY) || hoveredVideo;
  if (!v) {
    if (bannerMsg) bannerMsg.textContent = '這裡沒有影片元素，請移到影片畫面上再點選（按 Esc 取消）';
    return;
  }
  const urls = [];
  for (const raw of [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(s => s.src)]) {
    if (raw && !raw.startsWith('blob:') && !raw.startsWith('data:')) {
      const u = absUrl(raw);
      if (u && !urls.includes(u)) urls.push(u);
    }
  }
  const meta = metaFromVideo(v);
  if (!meta.thumb) {
    const pt = getPageThumb();
    if (pt) { meta.thumb = pt; meta.thumbFallback = true; }
  }
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'picker-picked',
    urls,
    meta,
    pageTitle: document.title,
    pageUrl: location.href
  }).catch(() => {});
}

function onPickerKey(e) {
  if (e.key !== 'Escape') return;
  if (pickerActive) {
    e.preventDefault();
    e.stopImmediatePropagation();
    chrome.runtime.sendMessage({ target: 'background', type: 'picker-cancel' }).catch(() => {});
  } else if (modalEl) {
    closeConfirmModal();
  }
}

function startPicker() {
  closeConfirmModal();
  if (pickerActive) return;
  pickerActive = true;
  hoveredVideo = null;
  ensureUi();

  hlBox = document.createElement('div');
  hlBox.className = 'hl';
  hlTag = document.createElement('div');
  hlTag.className = 'hl-tag';
  hlBox.append(hlTag);
  uiShadow.append(hlBox);

  if (window === window.top) {
    bannerEl = document.createElement('div');
    bannerEl.className = 'banner';
    bannerMsg = document.createElement('span');
    bannerMsg.textContent = '請移到要下載的影片上並點擊（按 Esc 取消）';
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = () => chrome.runtime.sendMessage({ target: 'background', type: 'picker-cancel' }).catch(() => {});
    bannerEl.append(bannerMsg, cancelBtn);
    uiShadow.append(bannerEl);
  }

  document.documentElement.style.cursor = 'crosshair';
  window.addEventListener('mousemove', onPickerMove, true);
  window.addEventListener('pointerdown', onPickerBlock, true);
  window.addEventListener('mousedown', onPickerBlock, true);
  window.addEventListener('mouseup', onPickerBlock, true);
  window.addEventListener('click', onPickerClick, true);
  window.addEventListener('keydown', onPickerKey, true);
  window.addEventListener('scroll', onPickerScroll, true);
  window.addEventListener('resize', onPickerScroll, true);
}

function stopPicker() {
  if (!pickerActive) return;
  pickerActive = false;
  hoveredVideo = null;
  document.documentElement.style.cursor = '';
  window.removeEventListener('mousemove', onPickerMove, true);
  window.removeEventListener('pointerdown', onPickerBlock, true);
  window.removeEventListener('mousedown', onPickerBlock, true);
  window.removeEventListener('mouseup', onPickerBlock, true);
  window.removeEventListener('click', onPickerClick, true);
  window.removeEventListener('keydown', onPickerKey, true);
  window.removeEventListener('scroll', onPickerScroll, true);
  window.removeEventListener('resize', onPickerScroll, true);
  if (hlBox) { hlBox.remove(); hlBox = null; hlTag = null; }
  if (bannerEl) { bannerEl.remove(); bannerEl = null; bannerMsg = null; }
  cleanupHostIfIdle();
}

function closeConfirmModal() {
  if (modalEl) { modalEl.remove(); modalEl = null; }
  window.removeEventListener('keydown', onPickerKey, true);
  cleanupHostIfIdle();
}

function showToast(text) {
  if (window !== window.top) return;
  ensureUi();
  if (toastEl) toastEl.remove();
  if (toastTimer) clearTimeout(toastTimer);
  toastEl = document.createElement('div');
  toastEl.className = 'toast';
  toastEl.textContent = text;
  uiShadow.append(toastEl);
  toastTimer = setTimeout(() => {
    if (toastEl) { toastEl.remove(); toastEl = null; }
    toastTimer = null;
    cleanupHostIfIdle();
  }, 3000);
}

function showConfirmModal({ candidates, meta, settings, tabTitle, tabUrl }) {
  if (window !== window.top) return;
  closeConfirmModal();
  ensureUi();
  window.addEventListener('keydown', onPickerKey, true);

  modalEl = document.createElement('div');
  modalEl.className = 'modal';

  const head = document.createElement('div');
  head.className = 'm-head';
  const headTitle = document.createElement('span');
  headTitle.textContent = '已選取影片';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'm-close';
  closeBtn.textContent = '×';
  closeBtn.onclick = closeConfirmModal;
  head.append(headTitle, closeBtn);

  const body = document.createElement('div');
  body.className = 'm-body';

  if (!candidates || !candidates.length) {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = '尚未偵測到此影片的串流網址。若是 HLS/DASH 播放器，請先按播放幾秒後再重新選取。';
    const actions = document.createElement('div');
    actions.className = 'm-actions';
    const retry = document.createElement('button');
    retry.className = 'btn btn-primary';
    retry.textContent = '重新選取';
    retry.onclick = () => {
      closeConfirmModal();
      chrome.runtime.sendMessage({ target: 'background', type: 'picker-restart' }).catch(() => startPicker());
    };
    const cancel = document.createElement('button');
    cancel.className = 'btn';
    cancel.textContent = '關閉';
    cancel.onclick = closeConfirmModal;
    actions.append(cancel, retry);
    body.append(hint, actions);
    modalEl.append(head, body);
    uiShadow.append(modalEl);
    return;
  }

  let selected = candidates[0];
  let variants = [];

  // 縮圖與標題預覽
  const preview = document.createElement('div');
  preview.className = 'm-preview';
  const thumbBox = document.createElement('div');
  thumbBox.className = 'm-thumb';
  thumbBox.innerHTML = '<svg viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>';
  const thumbSrc = meta?.thumb || selected.thumb || '';
  if (thumbSrc) {
    const img = document.createElement('img');
    img.referrerPolicy = 'no-referrer';
    img.src = thumbSrc;
    img.onerror = () => img.remove();
    thumbBox.append(img);
  }
  const durStr = fmtDur(meta?.duration || selected.duration);
  const resStr = (meta?.height || selected.height) ? `${meta?.height || selected.height}p` : '';
  if (durStr || resStr) {
    const b = document.createElement('span');
    b.className = 'm-badge';
    b.textContent = [resStr, durStr].filter(Boolean).join(' · ');
    thumbBox.append(b);
  }

  const info = document.createElement('div');
  info.className = 'm-info';
  const titleEl = document.createElement('div');
  titleEl.className = 'm-title';
  titleEl.textContent = meta?.title || selected.title || tabTitle || '影片';
  const subEl = document.createElement('div');
  subEl.className = 'm-sub';
  info.append(titleEl, subEl);
  preview.append(thumbBox, info);
  body.append(preview);

  // 多個候選串流時提供選擇
  let srcSelect = null;
  if (candidates.length > 1) {
    const fWrap = document.createElement('div');
    fWrap.className = 'm-field';
    const lbl = document.createElement('label');
    lbl.textContent = `偵測到 ${candidates.length} 個來源`;
    srcSelect = document.createElement('select');
    candidates.forEach((c, i) => {
      const sz = c.size ? ` (${(c.size / 1048576).toFixed(1)} MB)` : '';
      let shortUrl = c.url;
      try { const u = new URL(c.url); shortUrl = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname); } catch {}
      srcSelect.append(new Option(`[${c.kind.toUpperCase()}] ${shortUrl}${sz}`, i));
    });
    fWrap.append(lbl, srcSelect);
    body.append(fWrap);
  }

  // 畫質 & 格式列
  const optRow = document.createElement('div');
  optRow.className = 'm-row';

  const qWrap = document.createElement('div');
  qWrap.className = 'm-field';
  const qLbl = document.createElement('label');
  qLbl.textContent = '畫質';
  const qSelect = document.createElement('select');
  qWrap.append(qLbl, qSelect);

  const fWrap = document.createElement('div');
  fWrap.className = 'm-field';
  const fLbl = document.createElement('label');
  fLbl.textContent = '格式';
  const fSelect = document.createElement('select');
  for (const x of ['mp4', 'mkv', 'mp3']) {
    fSelect.append(new Option(x === 'mp3' ? 'mp3 (僅音訊)' : x + (x === 'mkv' ? ' (native)' : ''), x));
  }
  fSelect.value = settings?.format || 'mp4';
  fWrap.append(fLbl, fSelect);

  optRow.append(qWrap, fWrap);
  body.append(optRow);

  const actions = document.createElement('div');
  actions.className = 'm-actions';
  const repickBtn = document.createElement('button');
  repickBtn.className = 'btn';
  repickBtn.textContent = '重選';
  repickBtn.onclick = () => {
    closeConfirmModal();
    chrome.runtime.sendMessage({ target: 'background', type: 'picker-restart' }).catch(() => startPicker());
  };
  const dlBtn = document.createElement('button');
  dlBtn.className = 'btn btn-primary';
  dlBtn.textContent = '立即下載';
  actions.append(repickBtn, dlBtn);
  body.append(actions);

  let loadSeq = 0;
  async function syncSelected() {
    const seq = ++loadSeq;
    variants = [];
    dlBtn.disabled = false;
    subEl.textContent = `[${selected.kind.toUpperCase()}] ${selected.url}`;
    subEl.title = selected.url;

    if (selected.kind === 'file') {
      qWrap.style.display = 'none';
      return;
    }
    qWrap.style.display = '';
    qSelect.textContent = '';
    qSelect.append(new Option('載入畫質…', ''));
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'get-variants',
      url: selected.url,
      kind: selected.kind,
      frameId: selected.frameId ?? 0,
      reqHeaders: selected.reqHeaders || (tabUrl ? { referer: tabUrl, origin: '' } : null)
    }).catch(e => ({ ok: false, error: e?.message || '載入失敗' }));
    if (seq !== loadSeq) return;
    qSelect.textContent = '';
    if (!res?.ok) {
      qSelect.append(new Option('預設', ''));
      qSelect.title = res?.error || '無法載入畫質清單，仍可直接嘗試下載';
      return;
    }
    variants = res.variants || [];
    if (!variants.length) {
      qSelect.append(new Option('預設', ''));
    } else {
      variants.forEach((v, i) => qSelect.append(new Option(v.label, i)));
      if (settings?.quality === 'lowest') qSelect.value = String(variants.length - 1);
    }
  }

  if (srcSelect) {
    srcSelect.onchange = () => {
      selected = candidates[+srcSelect.value] || candidates[0];
      syncSelected();
    };
  }

  dlBtn.onclick = async () => {
    dlBtn.disabled = true;
    const v = variants[+qSelect.value] || null;
    let host = '';
    try { host = new URL(tabUrl || location.href).hostname; } catch {}
    const job = {
      url: selected.url,
      kind: selected.kind,
      title: meta?.title || selected.title || tabTitle || document.title,
      host,
      frameId: selected.frameId ?? 0,
      referer: tabUrl || location.href,
      reqHeaders: selected.reqHeaders || null,
      thumb: meta?.thumb || selected.thumb || '',
      format: fSelect.value,
      variant: v ? { index: v.index, url: v.url, id: v.id, audioUrl: v.audioUrl || '' } : null
    };
    await chrome.runtime.sendMessage({ target: 'background', type: 'start-download', job });
    closeConfirmModal();
    showToast('✓ 已開始下載（可點右上角擴充功能圖示查看進度）');
  };

  modalEl.append(head, body);
  uiShadow.append(modalEl);
  syncSelected();
}

function bufToBase64(buf) {
  const u8 = new Uint8Array(buf);
  const chunks = [];
  for (let i = 0; i < u8.length; i += 0x8000) {
    chunks.push(String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(''));
}

async function handlePageFetch(msg) {
  const opts = {};
  if (msg.headers && typeof msg.headers === 'object') opts.headers = msg.headers;
  let r;
  try {
    r = await fetch(msg.url, { ...opts, credentials: 'same-origin' });
    if (r.status === 401 || r.status === 403) {
      try {
        const r2 = await fetch(msg.url, { ...opts, credentials: 'include' });
        if (r2.ok) r = r2;
      } catch {}
    }
  } catch (e) {
    r = await fetch(msg.url, { ...opts, credentials: 'include' });
  }
  if (!r.ok) {
    return { ok: false, status: r.status, error: `${r.status} ${msg.url}` };
  }
  if (msg.as === 'text') {
    return { ok: true, text: await r.text() };
  }
  return { ok: true, b64: bufToBase64(await r.arrayBuffer()) };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'get-media-meta') {
    const v = findBestVideo(msg.url);
    const meta = v ? metaFromVideo(v) : { thumb: '', thumbFallback: false, duration: 0, width: 0, height: 0, title: '', pageTitle: getPageTitle() };
    if (!meta.thumb) {
      const pt = getPageThumb();
      if (pt) { meta.thumb = pt; meta.thumbFallback = true; }
    }
    sendResponse(meta);
    return;
  }
  if (msg.type === 'page-fetch') {
    handlePageFetch(msg)
      .then(res => sendResponse(res))
      .catch(e => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg.type === 'picker-start') {
    startPicker();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'picker-stop') {
    stopPicker();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'picker-confirm') {
    showConfirmModal(msg);
    sendResponse({ ok: true });
    return;
  }
});
