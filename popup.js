const $ = id => document.getElementById(id);
const STATUS_LABEL = { running: '下載中', done: '完成', error: '失敗', cancelled: '已取消' };
const PLAY_SVG = '<svg class="thumb-ph" viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>';
const GENERIC_FILENAME = /^(index|master|playlist|manifest|media|video|stream|chunklist|hls|dash|play|watch|clip|segment)[^/]*\.(m3u8|mpd|mp4|webm|m4v|mov|mkv)?$|^[0-9a-f_-]{12,}(\.[a-z0-9]+)?$/i;

function fmtSize(bytes, approx = false) {
  if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return '';
  const p = approx ? '≈ ' : '';
  if (bytes >= 1073741824) return p + (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return p + (bytes / 1048576).toFixed(1) + ' MB';
  return p + Math.max(1, Math.round(bytes / 1024)) + ' KB';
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

function cleanPageTitle(t) {
  return String(t || '')
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*[-–—|]\s*(YouTube|Vimeo|Bilibili|哔哩哔哩.*|Twitch)\s*$/i, '')
    .trim();
}

function urlLabel(raw) {
  try {
    const u = new URL(raw);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return seg || u.hostname;
  } catch {
    return raw;
  }
}

function urlHost(raw) {
  try { return new URL(raw).hostname; } catch { return ''; }
}

function displayTitle(it, tabTitle) {
  if (it.title) return it.title;
  const fname = urlLabel(it.url);
  const page = it.pageTitle || cleanPageTitle(tabTitle);
  if (it.kind !== 'file' || GENERIC_FILENAME.test(fname)) {
    return page || fname;
  }
  return fname || page;
}

function extLabel(it) {
  if (it.kind !== 'file') return it.kind.toUpperCase();
  const m = it.url.match(/\.(mp4|webm|m4v|mov|mkv)(\?|#|$)/i);
  return m ? m[1].toUpperCase() : 'VIDEO';
}

function captureVideoThumb(v) {
  try {
    if (!v.videoWidth || !v.videoHeight) return '';
    const scale = Math.min(160 / v.videoWidth, 90 / v.videoHeight, 1);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(v.videoWidth * scale));
    c.height = Math.max(1, Math.round(v.videoHeight * scale));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const out = c.toDataURL('image/jpeg', 0.65);
    return out.length <= 32000 ? out : '';
  } catch {
    return '';
  }
}

$('opt').onclick = () => chrome.runtime.openOptionsPage();

function switchTab(name) {
  const isVid = name === 'videos';
  $('tab-videos').classList.toggle('active', isVid);
  $('tab-downloads').classList.toggle('active', !isVid);
  $('panel-videos').hidden = !isVid;
  $('panel-downloads').hidden = isVid;
}

$('tab-videos').onclick = () => switchTab('videos');
$('tab-downloads').onclick = () => switchTab('downloads');
$('clear-done').onclick = () => {
  chrome.runtime.sendMessage({ target: 'background', type: 'clear-downloads' });
};

function createSimpleThumb(src, small) {
  const box = document.createElement('div');
  box.className = small ? 'thumb thumb-sm' : 'thumb';
  box.innerHTML = PLAY_SVG;
  if (src) {
    const img = document.createElement('img');
    img.className = 'thumb-media';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = src;
    img.onerror = () => img.remove();
    box.append(img);
  }
  return box;
}

function renderDownloads(jobs) {
  const list = $('dl-list');
  const activeCount = jobs.filter(j => j.status === 'running').length;
  const hasFinished = jobs.some(j => j.status !== 'running');

  const pill = $('count-downloads');
  pill.textContent = activeCount > 0 ? String(activeCount) : String(jobs.length);
  pill.classList.toggle('active', activeCount > 0);

  $('dl-toolbar').hidden = jobs.length === 0;
  $('dl-summary').textContent = activeCount > 0
    ? `進行中 ${activeCount} / 共 ${jobs.length} 筆`
    : `共 ${jobs.length} 筆紀錄`;
  $('clear-done').hidden = !hasFinished;

  list.textContent = '';
  if (!jobs.length) {
    list.className = 'empty';
    list.textContent = '目前沒有下載任務';
    return;
  }
  list.className = '';

  for (const j of jobs) {
    const card = document.createElement('div');
    card.className = 'job';

    const row = document.createElement('div');
    row.className = 'job-row';
    if (j.thumb) {
      row.append(createSimpleThumb(j.thumb, true));
    }

    const main = document.createElement('div');
    main.className = 'job-main';

    const head = document.createElement('div');
    head.className = 'job-head';
    const title = document.createElement('div');
    title.className = 'job-title';
    title.textContent = j.base;
    title.title = j.base;

    const kindTag = document.createElement('span');
    kindTag.className = 'tag';
    kindTag.textContent = `${j.kind.toUpperCase()}·${j.format.toUpperCase()}`;

    const stTag = document.createElement('span');
    stTag.className = 'tag ' + j.status;
    stTag.textContent = STATUS_LABEL[j.status] || j.status;

    head.append(title, kindTag, stTag);
    main.append(head);

    if (j.status === 'running') {
      const bar = document.createElement('progress');
      bar.max = 100;
      if (j.percent > 0) bar.value = j.percent;
      else bar.removeAttribute('value');
      main.append(bar);
    }

    const sub = document.createElement('div');
    sub.className = 'job-sub';
    const stText = document.createElement('div');
    stText.className = 'job-status';
    stText.textContent = j.statusText || '';
    sub.append(stText);

    if (j.status === 'running') {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => {
        cancelBtn.disabled = true;
        chrome.runtime.sendMessage({ target: 'background', type: 'cancel-download', jobId: j.id });
      };
      sub.append(cancelBtn);
    } else {
      if (j.status === 'done' && (j.chromeDownloadId || j.path)) {
        const showBtn = document.createElement('button');
        showBtn.className = 'btn';
        showBtn.textContent = '開啟資料夾';
        showBtn.onclick = () => {
          if (j.chromeDownloadId) {
            chrome.runtime.sendMessage({ target: 'background', type: 'reveal-download', downloadId: j.chromeDownloadId });
          } else if (j.path) {
            chrome.runtime.sendMessage({ target: 'background', type: 'reveal-native-path', path: j.path });
          }
        };
        sub.append(showBtn);
      }
      const rmBtn = document.createElement('button');
      rmBtn.className = 'btn';
      rmBtn.textContent = '移除';
      rmBtn.onclick = () => {
        chrome.runtime.sendMessage({ target: 'background', type: 'remove-download', jobId: j.id });
      };
      sub.append(rmBtn);
    }
    main.append(sub);
    row.append(main);
    card.append(row);

    if (j.logs && j.logs.length) {
      const pre = document.createElement('pre');
      pre.className = 'log';
      pre.textContent = j.logs.join('\n');
      card.append(pre);
    }
    list.append(card);
  }
}

function formatSaveSummary(S) {
  if (S.preferNative && S.nativePath) return `儲存至：${S.nativePath}` + (S.saveAs ? '（瀏覽器模式每次詢問）' : '');
  if (S.saveAs) return '儲存至：每次下載前詢問位置';
  const sub = S.folder ? `預設下載目錄/${S.folder}` : '瀏覽器預設下載目錄';
  return `儲存至：${sub}`;
}

$('change-path').onclick = () => chrome.runtime.openOptionsPage();

(async () => {
  const S = await getSettings();
  const pathText = formatSaveSummary(S);
  $('save-path').textContent = pathText;
  $('save-path').title = pathText;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const key = 'tab' + tab.id;
  const session = await chrome.storage.session.get([key, 'downloads']);
  const items = session[key] || [];
  const jobs = session.downloads || [];

  $('count-videos').textContent = String(items.length);
  renderDownloads(jobs);

  if (!items.length && jobs.length) {
    switchTab('downloads');
  }

  $('pick-video').onclick = async () => {
    const notice = $('notice');
    notice.hidden = true;
    const res = await chrome.runtime.sendMessage({ target: 'background', type: 'start-picker', tabId: tab.id }).catch(() => null);
    if (res?.ok) {
      window.close();
    } else {
      notice.textContent = res?.error || '無法啟動選取模式，請先重新整理此分頁';
      notice.hidden = false;
    }
  };

  // 請背景重新對尚未有縮圖或標題的項目向分頁取一次資訊
  if (items.some(it => !it.thumb || it.thumbFallback || !it.pageTitle)) {
    chrome.runtime.sendMessage({ target: 'background', type: 'refresh-thumbs', tabId: tab.id }).catch(() => {});
  }

  const list = $('list');
  const itemViews = new Map(); // url -> { el, update(it) }
  let host = '';
  try { host = new URL(tab.url).hostname; } catch {}

  function appendVideoItem(it) {
    if (itemViews.has(it.url)) {
      itemViews.get(it.url).update(it);
      return;
    }
    if (itemViews.size === 0) {
      list.textContent = '';
      list.className = '';
    }

    const state = {
      thumb: it.thumb || '',
      thumbFallback: !!it.thumbFallback,
      duration: it.duration || 0,
      size: it.kind === 'file' ? (it.size || 0) : 0,
      title: it.title || '',
      pageTitle: it.pageTitle || ''
    };
    let variants = [];

    const div = document.createElement('div');
    div.className = 'item';

    // 縮圖區
    const thumbBox = document.createElement('div');
    thumbBox.className = 'thumb';
    thumbBox.innerHTML = PLAY_SVG;

    const kindBadge = document.createElement('span');
    kindBadge.className = 'badge tl';
    kindBadge.textContent = extLabel(it);
    const resBadge = document.createElement('span');
    resBadge.className = 'badge bl';
    resBadge.hidden = true;
    const durBadge = document.createElement('span');
    durBadge.className = 'badge br';
    durBadge.hidden = true;
    thumbBox.append(kindBadge, resBadge, durBadge);

    let mediaEl = null;
    let usingVideoPreview = false;

    function setBadges(height, duration) {
      if (height) { resBadge.textContent = height + 'p'; resBadge.hidden = false; }
      if (duration) {
        state.duration = Math.round(duration);
        const d = fmtDur(duration);
        if (d) { durBadge.textContent = d; durBadge.hidden = false; }
      }
    }

    function showImage(src) {
      if (!src) return;
      if (mediaEl) mediaEl.remove();
      usingVideoPreview = false;
      const img = document.createElement('img');
      img.className = 'thumb-media';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = src;
      img.onerror = () => { if (mediaEl === img) { img.remove(); mediaEl = null; } };
      thumbBox.insertBefore(img, kindBadge);
      mediaEl = img;
    }

    let fallbackThumb = it.thumb || '';

    // 右側資訊與操作區
    const body = document.createElement('div');
    body.className = 'item-body';

    const titleEl = document.createElement('div');
    titleEl.className = 'item-title';
    const refreshTitle = cur => {
      const t = displayTitle(cur, tab.title);
      titleEl.textContent = t;
      titleEl.title = `${t}\n${cur.url}`;
    };
    refreshTitle(it);

    const metaEl = document.createElement('div');
    metaEl.className = 'item-meta';

    const row = document.createElement('div');
    row.className = 'row';
    const q = document.createElement('select');
    q.hidden = it.kind === 'file';
    const f = document.createElement('select');
    for (const x of ['mp4', 'mkv', 'mp3']) {
      f.append(new Option(x === 'mp3' ? 'mp3 (僅音訊)' : x + (x === 'mkv' ? ' (native)' : ''), x));
    }
    f.value = S.format;
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = '下載';

    function refreshMetaText() {
      let sizeStr = '';
      if (it.kind === 'file') {
        sizeStr = fmtSize(state.size, false);
      } else {
        const v = variants[+q.value] || variants[0];
        if (v?.bandwidth && state.duration > 0) {
          sizeStr = fmtSize((v.bandwidth / 8) * state.duration, true);
        }
      }
      const parts = [sizeStr, urlHost(it.url) || it.url].filter(Boolean);
      metaEl.textContent = parts.join(' · ');
      metaEl.title = it.url;
    }

    function showDirectVideoPreview(url) {
      if (mediaEl) mediaEl.remove();
      usingVideoPreview = true;
      const v = document.createElement('video');
      v.className = 'thumb-media';
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      v.onloadedmetadata = () => {
        setBadges(v.videoHeight, v.duration);
        refreshMetaText();
        try {
          const t = Number.isFinite(v.duration) && v.duration > 0 ? Math.min(1, v.duration * 0.1) : 0.1;
          v.currentTime = t;
        } catch {}
      };
      v.onseeked = () => {
        const snap = captureVideoThumb(v);
        if (snap) { state.thumb = snap; state.thumbFallback = false; }
      };
      v.onerror = () => {
        if (mediaEl === v) { v.remove(); mediaEl = null; usingVideoPreview = false; }
        if (fallbackThumb) showImage(fallbackThumb);
      };
      thumbBox.insertBefore(v, kindBadge);
      mediaEl = v;
      const reqHeaders = state.reqHeaders || (tab.url ? { referer: tab.url, origin: '' } : null);
      chrome.runtime.sendMessage({ target: 'background', type: 'ensure-headers', urls: [url], reqHeaders })
        .catch(() => {})
        .finally(() => { if (mediaEl === v) v.src = url; });
    }

    state.reqHeaders = it.reqHeaders || null;
    setBadges(it.height, it.duration);
    if (it.kind === 'file' && (!it.thumb || it.thumbFallback)) {
      showDirectVideoPreview(it.url);
    } else if (it.thumb) {
      showImage(it.thumb);
    }

    row.append(q, f, btn);
    body.append(titleEl, metaEl, row);
    div.append(thumbBox, body);
    list.append(div);

    function applyVariants(vList) {
      variants = vList || [];
      q.textContent = '';
      if (!variants.length) {
        q.append(new Option('預設', ''));
      } else {
        variants.forEach((x, i) => q.append(new Option(x.label, i)));
        if (S.quality === 'lowest') q.value = String(variants.length - 1);
        const sel = variants[+q.value] || variants[0];
        if (sel?.height) setBadges(sel.height, 0);
      }
      refreshMetaText();
    }

    q.onchange = () => {
      const sel = variants[+q.value];
      if (sel?.height) setBadges(sel.height, 0);
      refreshMetaText();
    };

    if (it.kind !== 'file') {
      if (Array.isArray(it.variants) && it.variants.length) {
        applyVariants(it.variants);
      } else {
        q.append(new Option('載入畫質…', ''));
        const reqHeaders = state.reqHeaders || (tab.url ? { referer: tab.url, origin: '' } : null);
        chrome.runtime.sendMessage({
          target: 'background',
          type: 'get-variants',
          url: it.url,
          kind: it.kind,
          tabId: tab.id,
          frameId: it.frameId ?? 0,
          reqHeaders
        }).then(res => {
          if (res?.ok) {
            applyVariants(res.variants || []);
          } else {
            q.textContent = '';
            q.append(new Option('預設', ''));
            q.title = res?.error || '無法載入畫質清單，仍可直接嘗試下載';
          }
        }).catch(() => {
          q.textContent = '';
          q.append(new Option('預設', ''));
        });
      }
    }
    refreshMetaText();

    btn.onclick = async () => {
      const v = variants[+q.value] || null;
      const job = {
        url: it.url,
        kind: it.kind,
        title: state.title || state.pageTitle || cleanPageTitle(tab.title) || tab.title,
        host,
        tabId: tab.id,
        frameId: it.frameId ?? 0,
        referer: tab.url,
        reqHeaders: state.reqHeaders || null,
        thumb: state.thumb || fallbackThumb || '',
        format: f.value,
        variant: v ? { index: v.index, url: v.url, id: v.id, audioUrl: v.audioUrl || '' } : null
      };
      await chrome.runtime.sendMessage({ target: 'background', type: 'start-download', job });
      switchTab('downloads');
    };

    itemViews.set(it.url, {
      el: div,
      update(next) {
        setBadges(next.height, next.duration);
        if (next.title) state.title = next.title;
        if (next.pageTitle) state.pageTitle = next.pageTitle;
        if (next.reqHeaders) state.reqHeaders = next.reqHeaders;
        if (next.kind === 'file' && next.size) state.size = next.size;
        refreshTitle(next);
        if (Array.isArray(next.variants) && next.variants.length && !variants.length) {
          applyVariants(next.variants);
        } else {
          refreshMetaText();
        }
        if (next.thumb && (!state.thumb || (state.thumbFallback && !next.thumbFallback))) {
          fallbackThumb = next.thumb;
          if (!usingVideoPreview) {
            state.thumb = next.thumb;
            state.thumbFallback = !!next.thumbFallback;
            showImage(next.thumb);
          }
        }
      }
    });
  }

  function syncVideoList(nextList) {
    $('count-videos').textContent = String(nextList.length);
    const keep = new Set(nextList.map(x => x.url));
    for (const [url, view] of itemViews.entries()) {
      if (!keep.has(url)) {
        view.el.remove();
        itemViews.delete(url);
      }
    }
    if (!nextList.length) {
      list.className = 'empty';
      list.textContent = '尚未偵測到影片(請先播放影片)';
      return;
    }
    nextList.forEach(appendVideoItem);
  }

  syncVideoList(items);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    if (changes.downloads) {
      renderDownloads(changes.downloads.newValue || []);
    }
    if (changes[key]) {
      syncVideoList(changes[key].newValue || []);
    }
  });
})();
