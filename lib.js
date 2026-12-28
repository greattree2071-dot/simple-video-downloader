// 共用函式庫:設定、檔名範本、HLS / DASH 解析
const DEFAULTS = {
  filename: '{title}_{date}', folder: 'VideoDownloader', saveAs: false, nativePath: '',
  concurrency: 6, preferNative: true, quality: 'highest', format: 'mp4', blacklist: '',
  host: 'com.simple.videodownloader'
};
const getSettings = () => chrome.storage.sync.get(DEFAULTS);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const abs = (u, b) => new URL(u, b).href;
const sanitize = s => String(s || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';
const cleanFolder = f => String(f || '').split(/[\\/]/).map(s => s.trim()).filter(s => s && s !== '.' && s !== '..').map(sanitize).join('/');

function dateStamp(dateOnly = false) {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  return dateOnly ? day : `${day}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function makeName(tpl, { title, host }) {
  return sanitize(String(tpl || '{title}_{date}')
    .replace(/\{title\}/g, title || 'video')
    .replace(/\{host\}/g, host || '')
    .replace(/\{date\}/g, dateStamp(false)));
}
function resolveFolder(tpl, ctx = {}) {
  const raw = String(tpl || '')
    .replace(/\{host\}/g, sanitize(ctx.host || 'unknown'))
    .replace(/\{date\}/g, dateStamp(true));
  return cleanFolder(raw);
}
function resolveNativePath(tpl, ctx = {}) {
  const s = String(tpl || '').trim();
  if (!s) return '';
  return s
    .replace(/\{host\}/g, sanitize(ctx.host || 'unknown'))
    .replace(/\{date\}/g, dateStamp(true));
}
async function fetchWithCredFallback(url, opts) {
  try {
    return await fetch(url, { ...opts, credentials: 'include' });
  } catch (e) {
    if (opts?.signal?.aborted || e?.name === 'AbortError') throw e;
    return await fetch(url, { ...opts, credentials: 'omit' });
  }
}
async function fetchText(url, signal) {
  const r = await fetchWithCredFallback(url, { signal });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}
async function fetchBuf(entry, tries = 3, signal) {
  const url = typeof entry === 'string' ? entry : entry.url;
  const headers = typeof entry === 'string' ? undefined : entry.headers;
  for (let k = 0; ; k++) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
    try {
      const r = await fetchWithCredFallback(url, { signal, headers });
      if (!r.ok) throw new Error(r.status + ' ' + url);
      return await r.arrayBuffer();
    } catch (e) {
      if (signal?.aborted || k >= tries - 1) throw e;
      await sleep(500 * (k + 1));
    }
  }
}
async function fetchAll(entries, conc, cb, signal) {
  const out = new Array(entries.length); let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(conc, entries.length) }, async () => {
    while (next < entries.length) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      const i = next++; out[i] = await fetchBuf(entries[i], 3, signal); cb && cb(++done, entries.length);
    }
  }));
  return out;
}

// ---------- HLS ----------
function parseHlsAudioGroups(lines, base) {
  const groups = {};
  for (const l of lines) {
    if (!l.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO\b/.test(l)) continue;
    const gm = l.match(/GROUP-ID="([^"]+)"/), um = l.match(/URI="([^"]+)"/);
    if (!gm || !um) continue;
    const gid = gm[1], uri = abs(um[1], base), isDef = /DEFAULT=YES\b/.test(l);
    if (!groups[gid] || isDef) groups[gid] = uri;
  }
  return groups;
}
function parseHlsMaster(text, base) {
  const L = text.split(/\r?\n/).map(s => s.trim()), out = [];
  const audioGroups = parseHlsAudioGroups(L, base);
  L.forEach((l, i) => {
    if (!l.startsWith('#EXT-X-STREAM-INF:')) return;
    const bw = +(l.match(/[:,]BANDWIDTH=(\d+)/) || [])[1] || 0;
    const res = l.match(/RESOLUTION=(\d+)x(\d+)/) || [];
    const am = l.match(/AUDIO="([^"]+)"/);
    const audioUrl = am && audioGroups[am[1]] ? audioGroups[am[1]] : '';
    let j = i + 1; while (j < L.length && (L[j] === '' || L[j].startsWith('#'))) j++;
    if (j < L.length && L[j]) {
      out.push({ index: out.length, bandwidth: bw, height: +res[2] || 0, url: abs(L[j], base), audioUrl });
    }
  });
  return out;
}
function parseHlsChildren(text, base) {
  const urls = new Set();
  for (const v of parseHlsMaster(text, base)) urls.add(v.url);
  for (const l of text.split(/\r?\n/)) {
    const t = l.trim();
    if (t.startsWith('#EXT-X-MEDIA:') || t.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const m = t.match(/URI="([^"]+)"/);
      if (m) { try { urls.add(abs(m[1], base)); } catch {} }
    }
  }
  return [...urls];
}
function parseHlsDuration(text) {
  let sum = 0;
  for (const l of text.split(/\r?\n/)) {
    const m = l.trim().match(/^#EXTINF:([\d.]+)/);
    if (m) sum += parseFloat(m[1]) || 0;
  }
  return Math.round(sum);
}
function hlsMasterSig(variants) {
  return [...variants]
    .sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))
    .map(v => `${v.height}:${Math.round(v.bandwidth / 10000)}`)
    .join('|');
}
function canonicalUrlKey(raw) {
  try {
    const u = new URL(raw);
    for (const k of ['_', 't', 'ts', 'rnd', 'cb', 'cache', 'nc', 'sq']) u.searchParams.delete(k);
    u.hash = '';
    return u.origin + u.pathname + (u.searchParams.toString() ? '?' + u.searchParams.toString() : '');
  } catch {
    return raw;
  }
}
const hasSeparateAudio = t => /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/.test(t);

// ---------- DASH ----------
function parseIso(s) {
  if (!s) return 0;
  const m = s.match(/^P(?:(\d+)D)?T?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/);
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}
function fillTpl(s, v) {
  return s.replace(/\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g,
    (m, k, w) => { const x = String(v[k]); return w ? x.padStart(+w, '0') : x; }).replace(/\$\$/g, '$');
}
function parseDash(text, mpdUrl) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('MPD 解析失敗');
  const mpd = doc.documentElement;
  if (mpd.getAttribute('type') === 'dynamic') throw new Error('不支援直播 (dynamic) MPD');
  if (doc.getElementsByTagName('ContentProtection').length) throw new Error('此 DASH 串流有 DRM 保護');
  const kids = (el, n) => [...el.children].filter(c => c.localName === n);
  const baseOf = (el, b) => { const x = kids(el, 'BaseURL')[0]; return x ? abs(x.textContent.trim(), b) : b; };
  const periods = kids(mpd, 'Period');
  if (periods.length !== 1) throw new Error('多 Period 的 MPD 尚未支援');
  const period = periods[0], pBase = baseOf(period, baseOf(mpd, mpdUrl));
  const pDur = parseIso(period.getAttribute('duration')) || parseIso(mpd.getAttribute('mediaPresentationDuration'));
  const res = { video: [], audio: [] };
  for (const as of kids(period, 'AdaptationSet')) {
    const aBase = baseOf(as, pBase);
    for (const rep of kids(as, 'Representation')) {
      const attr = n => rep.getAttribute(n) || as.getAttribute(n) || '';
      const mime = attr('mimeType'), ct = as.getAttribute('contentType') || mime.split('/')[0];
      const type = ct === 'video' ? 'video' : ct === 'audio' ? 'audio' : null;
      if (!type) continue;
      const rBase = baseOf(rep, aBase);
      const r = { id: rep.getAttribute('id'), bandwidth: +rep.getAttribute('bandwidth') || 0, height: +attr('height') || 0,
        width: +attr('width') || 0, codecs: attr('codecs'), lang: as.getAttribute('lang') || '', init: null, segments: [] };
      const tpl = kids(rep, 'SegmentTemplate')[0] || kids(as, 'SegmentTemplate')[0] || kids(period, 'SegmentTemplate')[0];
      const list = kids(rep, 'SegmentList')[0] || kids(as, 'SegmentList')[0];
      const v0 = { RepresentationID: r.id, Bandwidth: r.bandwidth };
      if (tpl) {
        const ts = +tpl.getAttribute('timescale') || 1, start = +(tpl.getAttribute('startNumber') || 1);
        const media = tpl.getAttribute('media'), ini = tpl.getAttribute('initialization');
        if (ini) r.init = abs(fillTpl(ini, v0), rBase);
        const tl = kids(tpl, 'SegmentTimeline')[0];
        if (tl) {
          let t = 0, n = start;
          for (const S of kids(tl, 'S')) {
            if (S.hasAttribute('t')) t = +S.getAttribute('t');
            const d = +S.getAttribute('d'), rr = +(S.getAttribute('r') || 0);
            const cnt = rr < 0 ? Math.ceil((pDur * ts - t) / d) : rr + 1;
            for (let i = 0; i < cnt; i++, t += d, n++) r.segments.push(abs(fillTpl(media, { ...v0, Number: n, Time: t }), rBase));
          }
        } else {
          const d = +tpl.getAttribute('duration');
          if (!d || !pDur) throw new Error('無法計算 DASH 分段數量');
          const cnt = Math.ceil(pDur * ts / d);
          for (let i = 0; i < cnt; i++) r.segments.push(abs(fillTpl(media, { ...v0, Number: start + i, Time: i * d }), rBase));
        }
      } else if (list) {
        const ini = kids(list, 'Initialization')[0];
        if (ini) r.init = abs(ini.getAttribute('sourceURL'), rBase);
        r.segments = kids(list, 'SegmentURL').map(s => abs(s.getAttribute('media'), rBase));
      } else r.segments = [rBase]; // 單一檔案 (BaseURL)
      res[type].push({ ...r, index: res[type].length });
    }
  }
  for (const k of ['video', 'audio']) res[k].sort((a, b) => b.bandwidth - a.bandwidth);
  if (!res.video.length && !res.audio.length) throw new Error('MPD 中找不到可用串流');
  return res;
}

// ---------- 畫質清單 ----------
const label = v => [v.height ? v.height + 'p' : '', Math.round(v.bandwidth / 1000) + ' kbps'].filter(Boolean).join(' ');
async function listVariants(url, kind) {
  if (kind === 'hls') {
    const t = await fetchText(url);
    if (!t.includes('#EXT-X-STREAM-INF')) return [];
    return parseHlsMaster(t, url).sort((a, b) => b.bandwidth - a.bandwidth).map(v => ({ ...v, label: label(v) }));
  }
  if (kind === 'dash') {
    const d = parseDash(await fetchText(url), url);
    return d.video.map(v => ({ index: v.index, id: v.id, height: v.height, bandwidth: v.bandwidth, label: label(v) }));
  }
  return [];
}
