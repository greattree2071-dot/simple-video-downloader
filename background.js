importScripts('lib.js');

const VIDEO_EXT = /\.(mp4|webm|m4v|mov|mkv|m3u8|mpd)(\?|#|$)/i;
const VIDEO_MIME = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml))/i;
const MAX_JOBS = 50;

// ---------- 記憶體內執行狀態 ----------
const activeControllers = new Map(); // jobId -> { cancel: () => void }
const cancelledJobs = new Set();     // jobId
const offscreenActiveJobs = new Set();
const pendingBlobDownloads = new Map(); // downloadId -> { blobUrl, jobId, timer }
const directDownloads = new Map();      // downloadId -> jobId

let jobsQueue = Promise.resolve();
let lastBadgeKey = '';
let offscreenCreating = null;
let closeOffscreenTimer = null;
let directPollTimer = null;

// ---------- 影片偵測 ----------
function kindOf(url, mime) {
  if (/\.m3u8(\?|#|$)/i.test(url) || /mpegurl/i.test(mime)) return 'hls';
  if (/\.mpd(\?|#|$)/i.test(url) || /dash\+xml/i.test(mime)) return 'dash';
  return 'file';
}

async function blacklisted(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const host = new URL(tab.url).hostname;
    const list = (await getSettings()).blacklist.split(/\s+/).filter(Boolean);
    return list.some(d => host === d || host.endsWith('.' + d));
  } catch { return false; }
}

const tabQueues = new Map();      // tabId -> Promise
const tabHlsChildren = new Map(); // tabId -> Set<string>
const tabBaseUrls = new Map();    // tabId -> string (non-hash URL for SPA nav detection)
const reqHeadersByReqId = new Map(); // requestId -> { referer, origin, cookie }
const cookieByUrl = new Map();       // url or origin -> cookie (記憶體內供 native ffmpeg 使用)
const hostRuleIds = new Map();       // hostname -> DNR session ruleId
const ruleIdToHost = new Map();      // ruleId -> hostname
let nextRuleId = 1000;
let dnrQueue = Promise.resolve();

function rememberCookie(url, cookie) {
  if (!cookie || !url) return;
  if (cookieByUrl.size > 300) {
    const first = cookieByUrl.keys().next().value;
    if (first) cookieByUrl.delete(first);
  }
  cookieByUrl.set(url, cookie);
  try { cookieByUrl.set(new URL(url).origin, cookie); } catch {}
}

function lookupCookie(url) {
  if (!url) return '';
  if (cookieByUrl.has(url)) return cookieByUrl.get(url);
  try { return cookieByUrl.get(new URL(url).origin) || ''; } catch { return ''; }
}

function cleanHeaderVal(v) {
  return String(v || '').replace(/[\r\n]/g, '').trim();
}

function ensureHeaderRule(urls, reqHeaders) {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return Promise.resolve();
  const referer = cleanHeaderVal(reqHeaders?.referer);
  const origin = cleanHeaderVal(reqHeaders?.origin);
  const hosts = new Set();
  for (const raw of (urls || [])) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        hosts.add(u.hostname.toLowerCase());
      }
    } catch {}
  }
  if (!hosts.size) return Promise.resolve();

  const run = async () => {
    const removeRuleIds = [];
    const addRules = [];
    const reqHeaderOps = [];
    if (referer) reqHeaderOps.push({ header: 'Referer', operation: 'set', value: referer });
    if (origin) reqHeaderOps.push({ header: 'Origin', operation: 'set', value: origin });
    else reqHeaderOps.push({ header: 'Origin', operation: 'remove' });

    for (const host of hosts) {
      let id = hostRuleIds.get(host);
      if (!id) {
        id = nextRuleId++;
        if (nextRuleId > 1999) nextRuleId = 1000;
        const oldHost = ruleIdToHost.get(id);
        if (oldHost) hostRuleIds.delete(oldHost);
        hostRuleIds.set(host, id);
        ruleIdToHost.set(id, host);
      }
      removeRuleIds.push(id);
      const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
      const condition = {
        tabIds: [-1],
        resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'image', 'other']
      };
      if (isIp) condition.urlFilter = `||${host}/`;
      else condition.requestDomains = [host];
      addRules.push({
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: reqHeaderOps },
        condition
      });
    }
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
    } catch {}
  };
  const next = dnrQueue.then(run, run);
  dnrQueue = next.catch(() => {});
  return next;
}

function mutateTab(tabId, fn) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const run = async () => {
    const key = 'tab' + tabId;
    const data = (await chrome.storage.session.get(key))[key] || [];
    const changed = await fn(data);
    if (changed) await chrome.storage.session.set({ [key]: data });
    return data;
  };
  const next = prev.then(run, run);
  tabQueues.set(tabId, next.catch(() => {}));
  return next;
}

async function syncTabBadge(tabId, count) {
  const jobs = (await chrome.storage.session.get('downloads')).downloads || [];
  if (!jobs.some(j => j.status === 'running')) {
    chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
    if (count) chrome.action.setBadgeBackgroundColor({ tabId, color: '#d33' }).catch(() => {});
  }
}

function recordHlsChildren(tabId, urls) {
  if (!urls || !urls.length) return;
  let set = tabHlsChildren.get(tabId);
  if (!set) { set = new Set(); tabHlsChildren.set(tabId, set); }
  for (const u of urls) {
    set.add(u);
    set.add(canonicalUrlKey(u));
  }
}

function isKnownHlsChild(tabId, url, list) {
  const canon = canonicalUrlKey(url);
  const set = tabHlsChildren.get(tabId);
  if (set && (set.has(url) || set.has(canon))) return true;
  if (list) {
    for (const d of list) {
      if (d.childUrls && (d.childUrls.includes(url) || d.childUrls.some(c => canonicalUrlKey(c) === canon))) {
        return true;
      }
    }
  }
  return false;
}

function isSubPlaylistOfExistingMaster(item, list) {
  if (item.kind !== 'hls' || item.isMaster) return false;
  // 如 manifest.googlevideo.com/api/manifest/hls_playlist/... 在同 frame 已有 hls_variant 主清單時屬於子清單
  if (/manifest\.googlevideo\.com\/api\/manifest\/hls_playlist\//i.test(item.url)) {
    return list.some(d => d.kind === 'hls' && d.isMaster && d.frameId === item.frameId);
  }
  return false;
}

function mergeMeta(target, src) {
  let changed = false;
  if (src.thumb && (!target.thumb || (target.thumbFallback && !src.thumbFallback))) {
    target.thumb = src.thumb;
    target.thumbFallback = !!src.thumbFallback;
    changed = true;
  }
  if (src.duration && !target.duration) { target.duration = src.duration; changed = true; }
  if (src.width && !target.width) { target.width = src.width; changed = true; }
  if (src.height && !target.height) { target.height = src.height; changed = true; }
  if (src.title && !target.title) { target.title = src.title; changed = true; }
  if (src.pageTitle && !target.pageTitle) { target.pageTitle = src.pageTitle; changed = true; }
  if (target.kind === 'file' && src.size && !target.size) { target.size = src.size; changed = true; }
  if (src.reqHeaders && (src.reqHeaders.referer || src.reqHeaders.origin)) {
    if (!target.reqHeaders || (!target.reqHeaders.referer && src.reqHeaders.referer) || (!target.reqHeaders.origin && src.reqHeaders.origin)) {
      target.reqHeaders = {
        referer: src.reqHeaders.referer || target.reqHeaders?.referer || '',
        origin: src.reqHeaders.origin || target.reqHeaders?.origin || ''
      };
      changed = true;
    }
  }
  if (typeof src.frameId === 'number' && typeof target.frameId !== 'number') {
    target.frameId = src.frameId;
    changed = true;
  }
  return changed;
}

async function queryFrameMeta(tabId, url, frameId) {
  try {
    const meta = await chrome.tabs.sendMessage(tabId, { type: 'get-media-meta', url }, { frameId });
    if (meta && (meta.thumb || meta.duration || meta.height || meta.pageTitle)) return meta;
  } catch {}
  if (frameId !== 0) {
    try {
      const topMeta = await chrome.tabs.sendMessage(tabId, { type: 'get-media-meta', url }, { frameId: 0 });
      if (topMeta && (topMeta.thumb || topMeta.duration || topMeta.height || topMeta.pageTitle)) return topMeta;
    } catch {}
  }
  return null;
}

async function enrichItemMeta(tabId, url, frameId, allowRetry = true) {
  const meta = await queryFrameMeta(tabId, url, typeof frameId === 'number' ? frameId : 0);
  if (meta) {
    await mutateTab(tabId, data => {
      const it = data.find(d => d.url === url);
      return it ? mergeMeta(it, meta) : false;
    });
  }
  if (allowRetry && (!meta || !meta.thumb || meta.thumbFallback)) {
    setTimeout(() => { enrichItemMeta(tabId, url, frameId, false); }, 1800);
  }
}

async function addItem(tabId, item) {
  if (tabId < 0 || await blacklisted(tabId)) return;
  let isNew = false;
  let listChanged = false;
  let needEnrich = false;
  let targetUrl = item.url;
  const canon = canonicalUrlKey(item.url);

  const data = await mutateTab(tabId, list => {
    if (item.kind === 'hls' && !item.isMaster) {
      if (isKnownHlsChild(tabId, item.url, list) || isSubPlaylistOfExistingMaster(item, list)) {
        return false;
      }
    }

    // 若這是 HLS 主清單:先清掉先前誤收錄的子清單
    let pruned = false;
    if (item.kind === 'hls' && item.isMaster) {
      const childSet = new Set();
      for (const c of (item.childUrls || [])) {
        childSet.add(c);
        childSet.add(canonicalUrlKey(c));
      }
      for (let i = list.length - 1; i >= 0; i--) {
        const d = list[i];
        if (d.kind !== 'hls' || d.isMaster) continue;
        const isChild = childSet.has(d.url) || childSet.has(canonicalUrlKey(d.url))
          || (/manifest\.googlevideo\.com\/api\/manifest\/hls_playlist\//i.test(d.url) && d.frameId === item.frameId);
        if (isChild) {
          list.splice(i, 1);
          pruned = true;
        }
      }
    }

    // 查找重複項目:同網址、同 canonical URL、或同 frame 相同畫質結構的 HLS 主清單
    let existing = list.find(d => d.url === item.url);
    if (!existing && item.kind === 'hls' && item.isMaster && item.masterSig) {
      existing = list.find(d => d.kind === 'hls' && d.isMaster && d.frameId === item.frameId && d.masterSig === item.masterSig);
    }
    if (!existing && (item.kind === 'hls' || item.kind === 'dash')) {
      existing = list.find(d => d.kind === item.kind && d.frameId === item.frameId && canonicalUrlKey(d.url) === canon);
    }

    if (existing) {
      let changed = pruned;
      if (item.url !== existing.url) { existing.url = item.url; changed = true; }
      if (item.isMaster && !existing.isMaster) { existing.isMaster = true; changed = true; }
      if (item.masterSig) existing.masterSig = item.masterSig;
      if (item.variants && item.variants.length) { existing.variants = item.variants; changed = true; }
      if (item.childUrls && item.childUrls.length) {
        const merged = new Set([...(existing.childUrls || []), ...item.childUrls]);
        existing.childUrls = [...merged].slice(0, 80);
        changed = true;
      }
      existing.time = Math.max(existing.time || 0, item.time || 0);
      if (mergeMeta(existing, item)) changed = true;
      targetUrl = existing.url;
      listChanged = changed;
      return changed;
    }

    list.push(item);
    isNew = true;
    listChanged = true;
    needEnrich = !item.thumb || !!item.thumbFallback || !item.pageTitle;
    return true;
  });

  if (isNew || listChanged) {
    await syncTabBadge(tabId, data.length);
  }
  if (isNew && needEnrich) {
    enrichItemMeta(tabId, targetUrl, item.frameId, true);
  }
}

async function pageFetch(tabId, frameId, url, as = 'text', headers = null) {
  if (typeof tabId !== 'number' || tabId < 0) return { ok: false, error: '無效的分頁' };
  const fid = typeof frameId === 'number' ? frameId : 0;
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'page-fetch', url, as, headers }, { frameId: fid });
    if (res && res.ok) return res;
    if (fid !== 0) {
      const topRes = await chrome.tabs.sendMessage(tabId, { type: 'page-fetch', url, as, headers }, { frameId: 0 }).catch(() => null);
      if (topRes && topRes.ok) return topRes;
    }
    return res || { ok: false, error: '原分頁無法回應' };
  } catch (e) {
    if (fid !== 0) {
      try {
        const topRes = await chrome.tabs.sendMessage(tabId, { type: 'page-fetch', url, as, headers }, { frameId: 0 });
        if (topRes) return topRes;
      } catch {}
    }
    return { ok: false, error: e?.message || '無法連線原分頁' };
  }
}

async function fetchTextWithFallback(url, tabId, frameId, reqHeaders, signal) {
  await ensureHeaderRule([url], reqHeaders);
  try {
    return await fetchText(url, signal);
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') throw e;
    if (typeof tabId === 'number' && tabId >= 0) {
      const pf = await pageFetch(tabId, frameId, url, 'text');
      if (pf?.ok && typeof pf.text === 'string') return pf.text;
    }
    throw e;
  }
}

async function handleHlsDetected(tabId, item) {
  if (tabId < 0 || await blacklisted(tabId)) return;
  if (isKnownHlsChild(tabId, item.url)) return;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const text = await fetchTextWithFallback(item.url, tabId, item.frameId, item.reqHeaders, ac.signal)
      .finally(() => clearTimeout(timer));
    if (text.includes('#EXT-X-STREAM-INF')) {
      const variants = parseHlsMaster(text, item.url)
        .sort((a, b) => b.bandwidth - a.bandwidth)
        .map(v => ({ index: v.index, bandwidth: v.bandwidth, height: v.height, url: v.url, audioUrl: v.audioUrl || '', label: label(v) }));
      const childUrls = parseHlsChildren(text, item.url);
      recordHlsChildren(tabId, childUrls);
      ensureHeaderRule(childUrls, item.reqHeaders);
      await addItem(tabId, {
        ...item,
        isMaster: true,
        masterSig: hlsMasterSig(variants),
        variants,
        childUrls: childUrls.slice(0, 80)
      });
      return;
    }
    // 非主清單(媒體子清單):再次確認是否已被主清單納管
    if (isKnownHlsChild(tabId, item.url)) return;
    const dur = parseHlsDuration(text);
    await addItem(tabId, { ...item, isMaster: false, duration: dur || item.duration || 0 });
  } catch {
    if (!isKnownHlsChild(tabId, item.url)) {
      await addItem(tabId, item);
    }
  }
}

function onBeforeSendHeadersHandler(d) {
  if (d.tabId < 0) return;
  const h = d.requestHeaders || [];
  let referer = '', origin = '', cookie = '';
  for (const x of h) {
    const n = x.name.toLowerCase();
    if (n === 'referer') referer = x.value || '';
    else if (n === 'origin') origin = x.value || '';
    else if (n === 'cookie') cookie = x.value || '';
  }
  if (!referer && !origin && !cookie) return;
  if (reqHeadersByReqId.size > 500) {
    const first = reqHeadersByReqId.keys().next().value;
    if (first) reqHeadersByReqId.delete(first);
  }
  reqHeadersByReqId.set(d.requestId, { referer, origin, cookie });
}

try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersHandler,
    { urls: ['<all_urls>'] },
    ['requestHeaders', 'extraHeaders']
  );
} catch {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersHandler,
    { urls: ['<all_urls>'] },
    ['requestHeaders']
  );
}

chrome.webRequest.onCompleted.addListener(d => reqHeadersByReqId.delete(d.requestId), { urls: ['<all_urls>'] });
chrome.webRequest.onErrorOccurred.addListener(d => reqHeadersByReqId.delete(d.requestId), { urls: ['<all_urls>'] });

chrome.webRequest.onHeadersReceived.addListener(d => {
  const captured = reqHeadersByReqId.get(d.requestId);
  reqHeadersByReqId.delete(d.requestId);
  const h = d.responseHeaders || [];
  const get = n => (h.find(x => x.name.toLowerCase() === n) || {}).value || '';
  const mime = get('content-type'), rawSize = parseInt(get('content-length') || '0', 10);
  if (!(VIDEO_MIME.test(mime) || VIDEO_EXT.test(d.url))) return;
  if (/\.(ts|m4s)(\?|$)/i.test(d.url)) return;
  const kind = kindOf(d.url, mime);
  if (kind === 'file' && rawSize && rawSize < 100 * 1024) return;

  const init = d.initiator && /^https?:\/\//.test(d.initiator) ? d.initiator : '';
  const referer = captured?.referer || (init ? init + '/' : '');
  const origin = captured?.origin || (kind !== 'file' && init ? init : '');
  if (captured?.cookie) rememberCookie(d.url, captured.cookie);
  const reqHeaders = (referer || origin) ? { referer, origin } : null;

  // HLS / DASH 的 Content-Length 只是純文字清單大小(幾 KB),不能當影片大小
  const item = { url: d.url, kind, mime, size: kind === 'file' ? rawSize : 0, frameId: d.frameId, reqHeaders, time: Date.now() };
  if (reqHeaders) ensureHeaderRule([d.url], reqHeaders);
  if (kind === 'hls') {
    handleHlsDetected(d.tabId, item);
  } else {
    addItem(d.tabId, item);
  }
}, { urls: ['<all_urls>'] }, ['responseHeaders']);

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url) return;
  const baseUrl = info.url.split('#')[0];
  const prevUrl = tabBaseUrls.get(tabId);
  const urlChanged = prevUrl !== undefined && prevUrl !== baseUrl;
  tabBaseUrls.set(tabId, baseUrl);
  if (info.status === 'loading' || urlChanged) {
    tabQueues.delete(tabId);
    tabHlsChildren.delete(tabId);
    await chrome.storage.session.remove('tab' + tabId);
    await syncTabBadge(tabId, 0);
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  tabQueues.delete(tabId);
  tabHlsChildren.delete(tabId);
  tabBaseUrls.delete(tabId);
  chrome.storage.session.remove('tab' + tabId);
});

// ---------- 下載任務狀態與 Icon Badge ----------
function mutateJobs(fn) {
  const run = async () => {
    const data = await chrome.storage.session.get('downloads');
    const jobs = Array.isArray(data.downloads) ? data.downloads : [];
    const res = await fn(jobs);
    if (jobs.length > MAX_JOBS) jobs.length = MAX_JOBS;
    await chrome.storage.session.set({ downloads: jobs });
    await refreshBadges(jobs);
    return res;
  };
  const next = jobsQueue.then(run, run);
  jobsQueue = next.catch(() => {});
  return next;
}

function updateJob(id, patch) {
  return mutateJobs(jobs => {
    const j = jobs.find(x => x.id === id);
    if (!j) return;
    if (typeof patch === 'function') patch(j);
    else Object.assign(j, patch);
  });
}

function appendLog(id, text) {
  return updateJob(id, j => {
    j.logs = j.logs || [];
    j.logs.push(text);
  });
}

async function refreshBadges(jobs) {
  const active = jobs.filter(j => j.status === 'running');
  if (active.length > 0) {
    const badgeText = active.length === 1
      ? (active[0].percent > 0 ? `${Math.min(99, Math.round(active[0].percent))}%` : '↓1')
      : `↓${active.length}`;
    const title = active.length === 1
      ? `Video Downloader — 下載中: ${active[0].base} (${Math.round(active[0].percent)}%)`
      : `Video Downloader — 下載中 ${active.length} 個任務`;
    const key = 'active:' + badgeText;
    if (key === lastBadgeKey) return;
    lastBadgeKey = key;
    chrome.action.setBadgeText({ text: badgeText }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' }).catch(() => {});
    chrome.action.setTitle({ title }).catch(() => {});
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      chrome.action.setBadgeText({ tabId: t.id, text: badgeText }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ tabId: t.id, color: '#1a73e8' }).catch(() => {});
    }
  } else if (lastBadgeKey !== 'idle') {
    lastBadgeKey = 'idle';
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
    chrome.action.setTitle({ title: 'Video Downloader' }).catch(() => {});
    const allSession = await chrome.storage.session.get(null);
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      const items = allSession['tab' + t.id] || [];
      chrome.action.setBadgeText({ tabId: t.id, text: items.length ? String(items.length) : '' }).catch(() => {});
      if (items.length) {
        chrome.action.setBadgeBackgroundColor({ tabId: t.id, color: '#d33' }).catch(() => {});
      }
    }
  }
}

// ---------- Offscreen Document 管理 ----------
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const ctx = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen.html')]
    });
    return ctx.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  if (closeOffscreenTimer) {
    clearTimeout(closeOffscreenTimer);
    closeOffscreenTimer = null;
  }
  if (await hasOffscreen()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS', 'DOM_PARSER'],
      justification: '在背景執行 HLS/DASH 分段下載、解析與 Blob 合併,避免跳出新分頁'
    }).catch(e => {
      if (!String(e?.message || e).includes('Only a single offscreen document')) throw e;
    }).finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
}

function scheduleCloseOffscreen() {
  if (offscreenActiveJobs.size > 0 || pendingBlobDownloads.size > 0) return;
  if (closeOffscreenTimer) clearTimeout(closeOffscreenTimer);
  closeOffscreenTimer = setTimeout(async () => {
    closeOffscreenTimer = null;
    if (offscreenActiveJobs.size > 0 || pendingBlobDownloads.size > 0) return;
    if (await hasOffscreen()) {
      chrome.offscreen.closeDocument().catch(() => {});
    }
  }, 2000);
}

function finishBlobDownload(dlId) {
  const entry = pendingBlobDownloads.get(dlId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingBlobDownloads.delete(dlId);
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke-blob', blobUrl: entry.blobUrl }).catch(() => {});
  scheduleCloseOffscreen();
}

// ---------- 瀏覽器直接下載進度追蹤 ----------
const fmtMB = n => (n / 1048576).toFixed(1) + ' MB';

function ensureDirectPoller() {
  if (directPollTimer || directDownloads.size === 0) return;
  directPollTimer = setInterval(async () => {
    if (directDownloads.size === 0) {
      clearInterval(directPollTimer);
      directPollTimer = null;
      return;
    }
    for (const [dlId, jobId] of directDownloads.entries()) {
      const [item] = await chrome.downloads.search({ id: dlId });
      if (!item) continue;
      if (item.state === 'complete' || item.state === 'interrupted') {
        directDownloads.delete(dlId);
        activeControllers.delete(jobId);
        if (item.state === 'complete') {
          updateJob(jobId, { status: 'done', percent: 100, statusText: '完成' });
        } else if (cancelledJobs.has(jobId) || item.error === 'USER_CANCELED') {
          cancelledJobs.delete(jobId);
          updateJob(jobId, { status: 'cancelled', statusText: '已取消' });
        } else {
          updateJob(jobId, { status: 'error', statusText: '失敗: ' + (item.error || '下載中斷') });
        }
        continue;
      }
      if (item.totalBytes > 0) {
        const pct = Math.min(99.9, (item.bytesReceived / item.totalBytes) * 100);
        updateJob(jobId, {
          percent: pct,
          statusText: `瀏覽器下載中 ${fmtMB(item.bytesReceived)} / ${fmtMB(item.totalBytes)}`
        });
      } else if (item.bytesReceived > 0) {
        updateJob(jobId, { statusText: `瀏覽器下載中 ${fmtMB(item.bytesReceived)}` });
      }
    }
  }, 500);
}

chrome.downloads.onChanged.addListener(delta => {
  const st = delta.state?.current;
  if (st === 'complete' || st === 'interrupted') {
    if (pendingBlobDownloads.has(delta.id)) {
      finishBlobDownload(delta.id);
    }
    if (directDownloads.has(delta.id)) {
      const jobId = directDownloads.get(delta.id);
      directDownloads.delete(delta.id);
      activeControllers.delete(jobId);
      if (st === 'complete') {
        updateJob(jobId, { status: 'done', percent: 100, statusText: '完成' });
      } else if (cancelledJobs.has(jobId) || delta.error?.current === 'USER_CANCELED') {
        cancelledJobs.delete(jobId);
        updateJob(jobId, { status: 'cancelled', statusText: '已取消' });
      } else {
        updateJob(jobId, { status: 'error', statusText: '失敗: ' + (delta.error?.current || '下載中斷') });
      }
    }
  }
});

// ---------- Native Host 下載 ----------
function runNative(jobId, job, S, base) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = chrome.runtime.connectNative(S.host);
    } catch (e) {
      return reject(Object.assign(new Error(e.message || '無法連線 native host'), { unavailable: true }));
    }
    let got = false, settled = false, lastProg = 0;
    activeControllers.set(jobId, {
      cancel: () => {
        try { port.postMessage({ cmd: 'cancel' }); } catch {}
        try { port.disconnect(); } catch {}
      }
    });
    port.onMessage.addListener(m => {
      got = true;
      if (m.type === 'progress') {
        const now = Date.now();
        if (now - lastProg >= 150 || m.percent >= 99) {
          lastProg = now;
          updateJob(jobId, {
            mode: 'native',
            percent: m.percent,
            statusText: `ffmpeg 處理中 ${m.percent.toFixed(1)}%`
          });
        }
      } else if (m.type === 'done') {
        settled = true;
        activeControllers.delete(jobId);
        port.disconnect();
        resolve(m.path);
      } else if (m.type === 'error') {
        settled = true;
        activeControllers.delete(jobId);
        port.disconnect();
        reject(new Error(m.message));
      }
    });
    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      activeControllers.delete(jobId);
      if (cancelledJobs.has(jobId)) {
        return reject(Object.assign(new Error('已取消'), { cancelled: true }));
      }
      const e = chrome.runtime.lastError;
      reject(Object.assign(new Error(e ? e.message : 'native host 已中斷'), { unavailable: !got }));
    });
    const referer = job.reqHeaders?.referer || job.referer || '';
    const origin = job.reqHeaders?.origin || '';
    const cookie = lookupCookie(job.url) || lookupCookie(job.variant?.url);
    const headers = { 'User-Agent': navigator.userAgent };
    if (referer) headers.Referer = referer;
    if (origin) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    port.postMessage({
      cmd: 'download', url: job.url, kind: job.kind, format: job.format, name: base,
      folder: resolveFolder(S.folder, job),
      save_dir: resolveNativePath(S.nativePath, job),
      variant: job.variant ? job.variant.index : null,
      headers
    });
  });
}

// ---------- 下載主流程 ----------
async function executeJob(jobId, job, S, base) {
  try {
    const effectiveHeaders = job.reqHeaders || (job.referer ? { referer: job.referer, origin: '' } : null);
    const needNative = job.format !== 'mp4';
    if (S.preferNative || needNative) {
      try {
        const path = await runNative(jobId, job, S, base);
        await updateJob(jobId, { status: 'done', percent: 100, path, statusText: '完成: ' + path });
        return;
      } catch (e) {
        if (e.cancelled || cancelledJobs.has(jobId)) {
          cancelledJobs.delete(jobId);
          await updateJob(jobId, { status: 'cancelled', statusText: '已取消' });
          return;
        }
        if (!e.unavailable) throw e;
        if (needNative) throw new Error('此格式需要 native host: ' + e.message);
        await appendLog(jobId, 'Native host 不可用,改用純 JS 模式 (' + e.message + ')');
      }
    }

    if (cancelledJobs.has(jobId)) {
      cancelledJobs.delete(jobId);
      await updateJob(jobId, { status: 'cancelled', statusText: '已取消' });
      return;
    }

    if (job.kind === 'file') {
      await ensureHeaderRule([job.url], effectiveHeaders);
      const ext = job.url.match(/\.(mp4|webm|m4v|mov|mkv)(\?|#|$)/i)?.[1] || 'mp4';
      const folder = resolveFolder(S.folder, job);
      const filename = (folder ? folder + '/' : '') + `${base}.${ext}`;
      const dlId = await chrome.downloads.download({ url: job.url, filename, saveAs: !!S.saveAs });
      directDownloads.set(dlId, jobId);
      activeControllers.set(jobId, {
        cancel: () => chrome.downloads.cancel(dlId).catch(() => {})
      });
      await updateJob(jobId, { mode: 'browser', chromeDownloadId: dlId, statusText: '瀏覽器下載中…' });
      ensureDirectPoller();
      return;
    }

    // HLS / DASH 純 JS 模式:先確保請求標頭規則生效,再交由隱藏的 offscreen document 執行
    await ensureHeaderRule([job.url, job.variant?.url, job.variant?.audioUrl].filter(Boolean), effectiveHeaders);
    await ensureOffscreen();
    offscreenActiveJobs.add(jobId);
    activeControllers.set(jobId, {
      cancel: () => chrome.runtime.sendMessage({ target: 'offscreen', type: 'cancel-job', jobId }).catch(() => {})
    });
    await updateJob(jobId, { mode: 'js', statusText: '解析串流中…' });
    const payload = {
      target: 'offscreen',
      type: 'run-job',
      jobId,
      job: { ...job, reqHeaders: effectiveHeaders },
      settings: S,
      base
    };
    let sent = false, lastErr = null;
    for (let attempt = 0; attempt < 2 && !sent; attempt++) {
      try {
        await chrome.runtime.sendMessage(payload);
        sent = true;
      } catch (err) {
        lastErr = err;
        await sleep(200);
        await ensureOffscreen();
      }
    }
    if (!sent) {
      offscreenActiveJobs.delete(jobId);
      activeControllers.delete(jobId);
      await updateJob(jobId, { status: 'error', statusText: '失敗: ' + (lastErr?.message || 'offscreen 無法啟動') });
      scheduleCloseOffscreen();
    }
  } catch (e) {
    activeControllers.delete(jobId);
    cancelledJobs.delete(jobId);
    await updateJob(jobId, { status: 'error', statusText: '失敗: ' + (e?.message || String(e)) });
  }
}

// ---------- 訊息路由 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // content script 回報偵測到的影片
  if (msg.type === 'found' && sender.tab) {
    const kind = kindOf(msg.url, '');
    const ref = sender.url || sender.tab.url || '';
    const reqHeaders = ref && /^https?:\/\//.test(ref) ? { referer: ref, origin: '' } : null;
    const item = {
      url: msg.url,
      kind,
      mime: '',
      size: 0,
      frameId: sender.frameId ?? 0,
      reqHeaders,
      thumb: msg.thumb || '',
      thumbFallback: !!msg.thumbFallback,
      duration: msg.duration || 0,
      width: msg.width || 0,
      height: msg.height || 0,
      title: msg.title || '',
      pageTitle: msg.pageTitle || '',
      time: Date.now()
    };
    if (reqHeaders) ensureHeaderRule([msg.url], reqHeaders);
    if (kind === 'hls') handleHlsDetected(sender.tab.id, item);
    else addItem(sender.tab.id, item);
    return;
  }

  if (msg.target !== 'background') return;

  if (msg.type === 'offscreen-ping') {
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'refresh-thumbs' && typeof msg.tabId === 'number') {
    (async () => {
      const key = 'tab' + msg.tabId;
      const list = (await chrome.storage.session.get(key))[key] || [];
      for (const it of list) {
        if (!it.thumb || it.thumbFallback || !it.pageTitle) {
          enrichItemMeta(msg.tabId, it.url, it.frameId, false);
        }
      }
    })();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'start-download') {
    (async () => {
      const S = await getSettings();
      const job = {
        ...msg.job,
        tabId: typeof msg.job.tabId === 'number' ? msg.job.tabId : (sender.tab?.id ?? -1),
        frameId: typeof msg.job.frameId === 'number' ? msg.job.frameId : (sender.frameId ?? 0)
      };
      const base = makeName(S.filename, job);
      const id = 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      const record = {
        id,
        base,
        kind: job.kind,
        format: job.format,
        thumb: job.thumb || '',
        mode: S.preferNative || job.format !== 'mp4' ? 'native' : 'js',
        status: 'running',
        percent: 0,
        statusText: '準備中…',
        logs: [],
        path: null,
        chromeDownloadId: null,
        time: Date.now()
      };
      await mutateJobs(jobs => { jobs.unshift(record); });
      executeJob(id, job, S, base);
      sendResponse({ ok: true, id });
    })();
    return true;
  }

  if (msg.type === 'cancel-download') {
    const { jobId } = msg;
    cancelledJobs.add(jobId);
    const ctrl = activeControllers.get(jobId);
    if (ctrl) ctrl.cancel();
    else updateJob(jobId, { status: 'cancelled', statusText: '已取消' });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'remove-download') {
    mutateJobs(jobs => {
      const idx = jobs.findIndex(j => j.id === msg.jobId && j.status !== 'running');
      if (idx >= 0) jobs.splice(idx, 1);
    });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'clear-downloads') {
    mutateJobs(jobs => {
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i].status !== 'running') jobs.splice(i, 1);
      }
    });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'reveal-download' && msg.downloadId) {
    chrome.downloads.show(msg.downloadId);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'reveal-native-path' && msg.path) {
    (async () => {
      try {
        const S = await getSettings();
        const port = chrome.runtime.connectNative(S.host);
        port.onMessage.addListener(() => { try { port.disconnect(); } catch {} });
        port.postMessage({ cmd: 'reveal_file', path: msg.path });
      } catch {}
    })();
    sendResponse({ ok: true });
    return;
  }

  // Offscreen 回報事件
  if (msg.type === 'job-progress') {
    updateJob(msg.jobId, j => {
      if (j.status === 'running') {
        j.percent = msg.percent;
        j.statusText = msg.statusText;
      }
    });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'job-log') {
    appendLog(msg.jobId, msg.text);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'job-save-blob') {
    (async () => {
      try {
        const dlId = await chrome.downloads.download({
          url: msg.blobUrl,
          filename: msg.filename,
          saveAs: !!msg.saveAs
        });
        const timeoutMs = msg.saveAs ? 600000 : 120000;
        const timer = setTimeout(() => finishBlobDownload(dlId), timeoutMs);
        pendingBlobDownloads.set(dlId, { blobUrl: msg.blobUrl, jobId: msg.jobId, timer });
        await updateJob(msg.jobId, { chromeDownloadId: dlId });
        const [item] = await chrome.downloads.search({ id: dlId });
        if (item && (item.state === 'complete' || item.state === 'interrupted')) {
          finishBlobDownload(dlId);
        }
        sendResponse({ ok: true, downloadId: dlId });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }

  if (msg.type === 'job-done') {
    offscreenActiveJobs.delete(msg.jobId);
    activeControllers.delete(msg.jobId);
    cancelledJobs.delete(msg.jobId);
    updateJob(msg.jobId, { status: 'done', percent: 100, statusText: msg.statusText || '完成' });
    scheduleCloseOffscreen();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'job-cancelled') {
    offscreenActiveJobs.delete(msg.jobId);
    activeControllers.delete(msg.jobId);
    cancelledJobs.delete(msg.jobId);
    updateJob(msg.jobId, { status: 'cancelled', statusText: '已取消' });
    scheduleCloseOffscreen();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'job-error') {
    offscreenActiveJobs.delete(msg.jobId);
    activeControllers.delete(msg.jobId);
    cancelledJobs.delete(msg.jobId);
    updateJob(msg.jobId, { status: 'error', statusText: '失敗: ' + (msg.message || '未知錯誤') });
    scheduleCloseOffscreen();
    sendResponse({ ok: true });
    return;
  }

  // ---------- 網頁影片元素點選 (Picker) ----------
  if (msg.type === 'start-picker' && typeof msg.tabId === 'number') {
    chrome.tabs.sendMessage(msg.tabId, { type: 'picker-start' })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, error: '無法啟動選取模式，請先重新整理此分頁（或此頁面不支援）' }));
    return true;
  }

  if (msg.type === 'picker-cancel' && sender.tab) {
    chrome.tabs.sendMessage(sender.tab.id, { type: 'picker-stop' }).catch(() => {});
    return;
  }

  if (msg.type === 'picker-restart' && sender.tab) {
    chrome.tabs.sendMessage(sender.tab.id, { type: 'picker-start' }).catch(() => {});
    return;
  }

  if (msg.type === 'picker-picked' && sender.tab) {
    (async () => {
      const tabId = sender.tab.id;
      const frameId = sender.frameId ?? 0;
      chrome.tabs.sendMessage(tabId, { type: 'picker-stop' }).catch(() => {});

      const meta = msg.meta || {};
      const directUrls = [...new Set((msg.urls || []).filter(u => u && !u.startsWith('blob:') && !u.startsWith('data:')))];
      let candidates = [];

      if (directUrls.length) {
        for (const url of directUrls) {
          await addItem(tabId, {
            url,
            kind: kindOf(url, ''),
            mime: '',
            size: 0,
            frameId,
            thumb: meta.thumb || '',
            thumbFallback: !!meta.thumbFallback,
            duration: meta.duration || 0,
            width: meta.width || 0,
            height: meta.height || 0,
            title: meta.title || '',
            time: Date.now()
          });
        }
        const key = 'tab' + tabId;
        const all = (await chrome.storage.session.get(key))[key] || [];
        candidates = directUrls.map(u => all.find(x => x.url === u)).filter(Boolean);
      } else {
        const key = 'tab' + tabId;
        const all = (await chrome.storage.session.get(key))[key] || [];
        const sameFrame = all.filter(it => it.frameId === frameId);
        const pool = sameFrame.length ? sameFrame : all;
        candidates = [...pool].sort((a, b) => {
          const score = x => (x.kind !== 'file' ? 2 : 0) + (x.size > 1048576 ? 1 : 0);
          return score(b) - score(a) || (b.time || 0) - (a.time || 0);
        });
        if (candidates.length && (meta.thumb || meta.duration || meta.height)) {
          await mutateTab(tabId, list => {
            const top = list.find(x => x.url === candidates[0].url);
            return top ? mergeMeta(top, meta) : false;
          });
          candidates[0] = { ...candidates[0], ...meta, thumb: meta.thumb || candidates[0].thumb || '' };
        }
      }

      const S = await getSettings();
      let tab = sender.tab;
      try { tab = await chrome.tabs.get(tabId); } catch {}
      chrome.tabs.sendMessage(tabId, {
        type: 'picker-confirm',
        candidates,
        meta,
        settings: { format: S.format, quality: S.quality },
        tabTitle: tab.title || msg.pageTitle || '',
        tabUrl: tab.url || msg.pageUrl || ''
      }, { frameId: 0 }).catch(() => {});
    })();
    return;
  }

  if (msg.type === 'ensure-headers') {
    ensureHeaderRule(msg.urls, msg.reqHeaders)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'job-page-fetch') {
    pageFetch(msg.tabId, msg.frameId, msg.url, msg.as || 'base64', msg.headers || null)
      .then(res => sendResponse(res))
      .catch(e => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'get-variants') {
    (async () => {
      try {
        const tabId = typeof msg.tabId === 'number' ? msg.tabId : (sender.tab?.id ?? -1);
        const frameId = typeof msg.frameId === 'number' ? msg.frameId : (sender.frameId ?? 0);
        await ensureHeaderRule([msg.url], msg.reqHeaders);
        if (msg.kind === 'hls') {
          const text = await fetchTextWithFallback(msg.url, tabId, frameId, msg.reqHeaders);
          const variants = text.includes('#EXT-X-STREAM-INF')
            ? parseHlsMaster(text, msg.url)
                .sort((a, b) => b.bandwidth - a.bandwidth)
                .map(v => ({ ...v, label: label(v) }))
            : [];
          if (variants.length) ensureHeaderRule(variants.map(v => v.url), msg.reqHeaders);
          sendResponse({ ok: true, variants });
        } else if (msg.kind === 'dash') {
          const text = await fetchTextWithFallback(msg.url, tabId, frameId, msg.reqHeaders);
          await ensureOffscreen();
          const res = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'list-variants',
            url: msg.url,
            kind: 'dash',
            text
          });
          scheduleCloseOffscreen();
          sendResponse(res || { ok: false, error: '無法解析 DASH 清單' });
        } else {
          sendResponse({ ok: true, variants: [] });
        }
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
});
