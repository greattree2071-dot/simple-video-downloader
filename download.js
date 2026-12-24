const $ = id => document.getElementById(id);
const setStatus = t => $('status').textContent = t;
const log = t => $('log').textContent += t + '\n';
const progress = (a, b) => { $('bar').value = a / b; setStatus(`下載中 ${a}/${b}`); };

async function saveBlob(blob, name, S) {
  const folder = S.folder.split(/[\\/]/).map(sanitize).filter(s => s !== '..').join('/');
  const url = URL.createObjectURL(blob);
  await chrome.downloads.download({ url, filename: (folder ? folder + '/' : '') + name });
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

// ---------- Native (ffmpeg) ----------
function runNative(job, S, base) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(S.host);
    let got = false;
    port.onMessage.addListener(m => {
      got = true;
      if (m.type === 'progress') { $('bar').value = m.percent / 100; setStatus(`ffmpeg 處理中 ${m.percent.toFixed(1)}%`); }
      else if (m.type === 'done') { port.disconnect(); resolve(m.path); }
      else if (m.type === 'error') { port.disconnect(); reject(new Error(m.message)); }
    });
    port.onDisconnect.addListener(() => {
      const e = chrome.runtime.lastError;
      reject(Object.assign(new Error(e ? e.message : 'native host 已中斷'), { unavailable: !got }));
    });
    port.postMessage({ cmd: 'download', url: job.url, kind: job.kind, format: job.format, name: base, folder: S.folder,
      variant: job.variant ? job.variant.index : null,
      headers: { Referer: job.referer || '', 'User-Agent': navigator.userAgent } });
  });
}

// ---------- JS fallback ----------
async function decryptSeg(buf, key, iv, seq, cache) {
  const ck = cache[key] ||= fetchBuf(key).then(b => crypto.subtle.importKey('raw', b, 'AES-CBC', false, ['decrypt']));
  const ivb = new Uint8Array(16);
  if (iv) iv.padStart(32, '0').match(/../g).forEach((h, j) => ivb[j] = parseInt(h, 16));
  else new DataView(ivb.buffer).setUint32(12, seq);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivb }, await ck, buf);
}
async function jsHls(job, S, base) {
  let url = job.variant?.url || job.url, t = await fetchText(url);
  if (t.includes('#EXT-X-STREAM-INF')) { url = parseHlsMaster(t, url).sort((a, b) => b.bandwidth - a.bandwidth)[0].url; t = await fetchText(url); }
  const L = t.split(/\r?\n/).map(s => s.trim());
  if (L.some(l => /^#EXT-X-KEY/.test(l) && !/METHOD=(NONE|AES-128)/.test(l))) throw new Error('此串流使用 DRM/不支援的加密');
  if (L.some(l => l.startsWith('#EXT-X-BYTERANGE'))) throw new Error('BYTERANGE 串流請使用 native 模式');
  if (t.includes('#EXT-X-PLAYLIST-TYPE:EVENT') || !t.includes('#EXT-X-ENDLIST')) log('警告:可能是直播串流,僅下載目前清單內的分段');
  const ms = L.find(l => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  let seq = ms ? +ms.split(':')[1] : 0, key = null, iv = null, map = null; const segs = [];
  for (const l of L) {
    if (l.startsWith('#EXT-X-KEY')) {
      if (l.includes('AES-128')) { key = abs(l.match(/URI="([^"]+)"/)[1], url); const m = l.match(/IV=0x([0-9a-f]+)/i); iv = m && m[1]; }
      else key = null;
    } else if (l.startsWith('#EXT-X-MAP')) map = abs(l.match(/URI="([^"]+)"/)[1], url);
    else if (l && !l.startsWith('#')) segs.push({ url: abs(l, url), key, iv, seq: seq++ });
  }
  if (!segs.length) throw new Error('找不到分段');
  const cache = {};
  const bufs = await fetchAll(segs.map(s => s.url), S.concurrency, progress);
  const parts = [];
  if (map) parts.push(await fetchBuf(map));
  for (let i = 0; i < segs.length; i++)
    parts.push(segs[i].key ? await decryptSeg(bufs[i], segs[i].key, segs[i].iv, segs[i].seq, cache) : bufs[i]);
  const ext = map ? 'mp4' : 'ts';
  await saveBlob(new Blob(parts, { type: map ? 'video/mp4' : 'video/mp2t' }), `${base}.${ext}`, S);
  setStatus(`完成:${base}.${ext}` + (ext === 'ts' ? '(可用 ffmpeg -c copy 轉 mp4)' : ''));
}
async function jsDash(job, S, base) {
  const d = parseDash(await fetchText(job.url), job.url);
  const v = d.video.find(x => x.id === job.variant?.id) || d.video[0], a = d.audio[0];
  const dl = async (rep, name) => {
    const urls = [...(rep.init ? [rep.init] : []), ...rep.segments];
    const bufs = await fetchAll(urls, S.concurrency, progress);
    await saveBlob(new Blob(bufs, { type: 'video/mp4' }), name, S);
  };
  if (v) await dl(v, `${base}.video.mp4`);
  if (a) await dl(a, `${base}.audio.m4a`);
  setStatus('完成。DASH 音視訊為分開檔案,合併請用:');
  log(`ffmpeg -i "${base}.video.mp4" -i "${base}.audio.m4a" -c copy "${base}.mp4"\n(安裝 native host 後可自動合併)`);
}

(async () => {
  try {
    const S = await getSettings();
    const job = JSON.parse(decodeURIComponent(location.hash.slice(1)));
    const base = makeName(S.filename, job);
    $('name').textContent = base; document.title = base;
    const needNative = job.format !== 'mp4';
    if (S.preferNative || needNative) {
      try { const p = await runNative(job, S, base); setStatus('完成:' + p); $('bar').value = 1; return; }
      catch (e) {
        if (!e.unavailable) throw e;
        if (needNative) throw new Error('此格式需要 native host:' + e.message);
        log('Native host 不可用,改用純 JS 模式 (' + e.message + ')');
      }
    }
    if (job.kind === 'file') {
      const ext = job.url.match(/\.(mp4|webm|m4v|mov|mkv)(\?|#|$)/i)?.[1] || 'mp4';
      const folder = sanitize(S.folder);
      await chrome.downloads.download({ url: job.url, filename: `${folder}/${base}.${ext}` });
      setStatus('已交給瀏覽器下載'); $('bar').value = 1;
    } else if (job.kind === 'hls') await jsHls(job, S, base);
    else await jsDash(job, S, base);
    $('bar').value = 1;
  } catch (e) { setStatus('失敗:' + e.message); }
})();
