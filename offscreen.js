// Offscreen document:在背景執行純 JS HLS/DASH 下載、AES-128 解密與 Blob 組裝,不需開啟新分頁
const controllers = new Map(); // jobId -> AbortController
const blobUrls = new Set();
let keepaliveTimer = null;

function updateKeepalive() {
  const active = controllers.size > 0 || blobUrls.size > 0;
  if (active && !keepaliveTimer) {
    keepaliveTimer = setInterval(() => {
      chrome.runtime.sendMessage({ target: 'background', type: 'offscreen-ping' }).catch(() => {});
    }, 20000);
  } else if (!active && keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function sendBg(payload) {
  return chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => null);
}

function base64ToBuf(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
}

async function saveBlob(jobId, blob, name, S, job) {
  const folder = resolveFolder(S.folder, job);
  const filename = (folder ? folder + '/' : '') + name;
  const blobUrl = URL.createObjectURL(blob);
  blobUrls.add(blobUrl);
  updateKeepalive();
  const res = await sendBg({ type: 'job-save-blob', jobId, blobUrl, filename, saveAs: !!S.saveAs });
  if (!res || !res.ok) {
    URL.revokeObjectURL(blobUrl);
    blobUrls.delete(blobUrl);
    updateKeepalive();
    throw new Error(res?.error || '儲存檔案失敗');
  }
}

async function ensureHeaders(urls, reqHeaders) {
  if (!reqHeaders || (!reqHeaders.referer && !reqHeaders.origin)) return;
  const uniqueHosts = new Map();
  for (const u of urls) {
    if (!u) continue;
    try {
      const h = new URL(u).hostname;
      if (!uniqueHosts.has(h)) uniqueHosts.set(h, u);
    } catch {}
  }
  if (!uniqueHosts.size) return;
  await sendBg({ type: 'ensure-headers', urls: [...uniqueHosts.values()], reqHeaders });
}

function createFetcher(job, signal, log) {
  const canPageFetch = typeof job.tabId === 'number' && job.tabId >= 0;
  let usePage = false;
  let loggedSwitch = false;

  async function viaPage(url, as, headers) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
    const res = await sendBg({
      type: 'job-page-fetch',
      tabId: job.tabId,
      frameId: job.frameId ?? 0,
      url,
      as,
      headers: headers || null
    });
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
    if (!res || !res.ok) {
      const err = new Error(res?.error || '原分頁下載失敗');
      err.status = res?.status;
      throw err;
    }
    if (!loggedSwitch) {
      loggedSwitch = true;
      log('已自動切換為原分頁環境下載（繞過防盜連 403）');
    }
    return as === 'text' ? res.text : base64ToBuf(res.b64);
  }

  async function getText(url) {
    if (usePage && canPageFetch) return viaPage(url, 'text', null);
    try {
      return await fetchText(url, signal);
    } catch (e) {
      if (signal?.aborted || e?.name === 'AbortError' || !canPageFetch) throw e;
      try {
        const txt = await viaPage(url, 'text', null);
        usePage = true;
        return txt;
      } catch (e2) {
        if (e2?.status === 403 || /^403\b/.test(e2?.message || '')) {
          log('提示：原分頁請求也回傳 403，可能是串流簽章已過期，請重新整理影片頁面並按播放後再試。');
        }
        throw e2;
      }
    }
  }

  async function getBuf(entry, tries = 3) {
    const url = typeof entry === 'string' ? entry : entry.url;
    const headers = typeof entry === 'string' ? null : (entry.headers || null);
    for (let k = 0; ; k++) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      try {
        if (usePage && canPageFetch) {
          return await viaPage(url, 'base64', headers);
        }
        try {
          return await fetchBuf(entry, 1, signal);
        } catch (e) {
          if (signal?.aborted || e?.name === 'AbortError') throw e;
          if (canPageFetch && /^(401|403)\b|Failed to fetch/i.test(e?.message || '')) {
            const buf = await viaPage(url, 'base64', headers);
            usePage = true;
            return buf;
          }
          throw e;
        }
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError' || k >= tries - 1) throw e;
        await sleep(500 * (k + 1));
      }
    }
  }

  async function getAll(entries, conc, onProg) {
    const out = new Array(entries.length);
    let next = 0, done = 0;
    const workers = Math.min(usePage ? Math.min(conc, 4) : conc, entries.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (next < entries.length) {
        if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
        const i = next++;
        out[i] = await getBuf(entries[i], 3);
        onProg && onProg(++done, entries.length);
      }
    }));
    return out;
  }

  return { getText, getBuf, getAll };
}

async function decryptSeg(buf, key, iv, seq, cache, fetcher, signal) {
  const ck = cache[key] ||= fetcher.getBuf(key, 3).then(b =>
    crypto.subtle.importKey('raw', b, 'AES-CBC', false, ['decrypt'])
  );
  const ivb = new Uint8Array(16);
  if (iv) iv.padStart(32, '0').match(/../g).forEach((h, j) => ivb[j] = parseInt(h, 16));
  else new DataView(ivb.buffer).setUint32(12, seq);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivb }, await ck, buf);
}

function parseByteRange(spec, prevEnd) {
  const m = String(spec || '').match(/^(\d+)(?:@(\d+))?$/);
  if (!m) return null;
  const len = +m[1];
  const start = m[2] !== undefined ? +m[2] : (prevEnd >= 0 ? prevEnd + 1 : 0);
  return { start, end: start + len - 1 };
}

async function downloadHlsMedia(playlistUrl, preloadedText, job, S, fetcher, signal, onProg, log) {
  await ensureHeaders([playlistUrl], job.reqHeaders);
  const t = preloadedText ?? await fetcher.getText(playlistUrl);
  const L = t.split(/\r?\n/).map(s => s.trim());
  if (L.some(l => /^#EXT-X-KEY/.test(l) && !/METHOD=(NONE|AES-128)/.test(l))) {
    throw new Error('此串流使用 DRM/不支援的加密');
  }
  if (t.includes('#EXT-X-PLAYLIST-TYPE:EVENT') || !t.includes('#EXT-X-ENDLIST')) {
    log('警告:可能是直播串流,僅下載目前清單內的分段');
  }
  const ms = L.find(l => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  let seq = ms ? +ms.split(':')[1] : 0;
  let key = null, iv = null, map = null, pendingRange = null;
  const lastEndByUrl = new Map();
  const segs = [];

  for (const l of L) {
    if (l.startsWith('#EXT-X-KEY')) {
      if (l.includes('AES-128')) {
        const um = l.match(/URI="([^"]+)"/);
        if (um) key = abs(um[1], playlistUrl);
        const m = l.match(/IV=0x([0-9a-f]+)/i);
        iv = m && m[1];
      } else key = null;
    } else if (l.startsWith('#EXT-X-MAP')) {
      const um = l.match(/URI="([^"]+)"/);
      if (um) {
        const bm = l.match(/BYTERANGE="([^"]+)"/);
        const br = bm ? parseByteRange(bm[1], -1) : null;
        map = { url: abs(um[1], playlistUrl), headers: br ? { Range: `bytes=${br.start}-${br.end}` } : undefined };
      }
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = l.slice('#EXT-X-BYTERANGE:'.length).trim();
    } else if (l && !l.startsWith('#')) {
      const segUrl = abs(l, playlistUrl);
      let headers;
      if (pendingRange) {
        const br = parseByteRange(pendingRange, lastEndByUrl.get(segUrl) ?? -1);
        if (br) {
          headers = { Range: `bytes=${br.start}-${br.end}` };
          lastEndByUrl.set(segUrl, br.end);
        }
        pendingRange = null;
      }
      segs.push({ url: segUrl, headers, key, iv, seq: seq++ });
    }
  }
  if (!segs.length) throw new Error('找不到分段');

  await ensureHeaders([map?.url, ...segs.map(s => s.url), ...segs.map(s => s.key)], job.reqHeaders);
  const cache = {};
  const bufs = await fetcher.getAll(
    segs.map(s => s.headers ? { url: s.url, headers: s.headers } : s.url),
    S.concurrency,
    onProg
  );
  const parts = [];
  if (map) parts.push(await fetcher.getBuf(map, 3));
  for (let i = 0; i < segs.length; i++) {
    if (signal.aborted) throw new DOMException('已取消', 'AbortError');
    parts.push(segs[i].key
      ? await decryptSeg(bufs[i], segs[i].key, segs[i].iv, segs[i].seq, cache, fetcher, signal)
      : bufs[i]);
  }
  const isFmp4 = !!map;
  return {
    blob: new Blob(parts, { type: isFmp4 ? 'video/mp4' : 'video/mp2t' }),
    ext: isFmp4 ? 'mp4' : 'ts'
  };
}

async function jsHls(jobId, job, S, base, fetcher, signal, reportProgress, log) {
  let url = job.variant?.url || job.url;
  let audioUrl = job.variant?.audioUrl || '';
  await ensureHeaders([url], job.reqHeaders);
  let text = await fetcher.getText(url);
  if (text.includes('#EXT-X-STREAM-INF')) {
    const vars = parseHlsMaster(text, url).sort((a, b) => b.bandwidth - a.bandwidth);
    if (!vars.length) throw new Error('主清單中找不到可用畫質');
    const chosen = vars[0];
    url = chosen.url;
    if (!audioUrl && chosen.audioUrl) audioUrl = chosen.audioUrl;
    text = null;
  }

  if (audioUrl && audioUrl !== url) {
    const vid = await downloadHlsMedia(
      url, text, job, S, fetcher, signal,
      (a, b) => reportProgress((a / b) * 75, `下載視訊 ${a}/${b}`),
      log
    );
    const aud = await downloadHlsMedia(
      audioUrl, null, job, S, fetcher, signal,
      (a, b) => reportProgress(75 + (a / b) * 22, `下載音訊 ${a}/${b}`),
      log
    );
    reportProgress(98, '儲存檔案中…');
    const vName = `${base}.video.${vid.ext}`;
    const aName = `${base}.audio.${aud.ext === 'mp4' ? 'm4a' : aud.ext}`;
    await saveBlob(jobId, vid.blob, vName, S, job);
    await saveBlob(jobId, aud.blob, aName, S, job);
    log(`ffmpeg -i "${vName}" -i "${aName}" -c copy "${base}.mp4"\n(安裝 native host 後可自動合併音視訊)`);
    return '完成 (HLS 音視訊分開儲存,請見下方合併指令)';
  }

  const media = await downloadHlsMedia(
    url, text, job, S, fetcher, signal,
    (a, b) => reportProgress((a / b) * 95, `下載中 ${a}/${b}`),
    log
  );
  reportProgress(98, '儲存檔案中…');
  await saveBlob(jobId, media.blob, `${base}.${media.ext}`, S, job);
  return `完成: ${base}.${media.ext}` + (media.ext === 'ts' ? ' (可用 ffmpeg -c copy 轉 mp4)' : '');
}

async function jsDash(jobId, job, S, base, fetcher, signal, reportProgress, log) {
  await ensureHeaders([job.url], job.reqHeaders);
  const d = parseDash(await fetcher.getText(job.url), job.url);
  const v = d.video.find(x => x.id === job.variant?.id) || d.video[0];
  const a = d.audio[0];
  const dl = async (rep, name, label, startPct, spanPct) => {
    const urls = [...(rep.init ? [rep.init] : []), ...rep.segments];
    await ensureHeaders(urls, job.reqHeaders);
    const bufs = await fetcher.getAll(
      urls,
      S.concurrency,
      (done, total) => reportProgress(startPct + (done / total) * spanPct, `下載${label} ${done}/${total}`)
    );
    await saveBlob(jobId, new Blob(bufs, { type: 'video/mp4' }), name, S, job);
  };
  if (v && a) {
    await dl(v, `${base}.video.mp4`, '視訊', 0, 75);
    await dl(a, `${base}.audio.m4a`, '音訊', 75, 25);
  } else if (v) {
    await dl(v, `${base}.video.mp4`, '視訊', 0, 100);
  } else if (a) {
    await dl(a, `${base}.audio.m4a`, '音訊', 0, 100);
  }
  log(`ffmpeg -i "${base}.video.mp4" -i "${base}.audio.m4a" -c copy "${base}.mp4"\n(安裝 native host 後可自動合併)`);
  return '完成 (DASH 音視訊分開儲存,請見下方合併指令)';
}

async function runJob(jobId, job, S, base) {
  const ac = new AbortController();
  controllers.set(jobId, ac);
  updateKeepalive();
  let lastReport = 0;
  const reportProgress = (percent, statusText) => {
    const now = Date.now();
    if (now - lastReport < 150 && percent < 95) return;
    lastReport = now;
    sendBg({ type: 'job-progress', jobId, percent, statusText });
  };
  const log = text => sendBg({ type: 'job-log', jobId, text });
  const fetcher = createFetcher(job, ac.signal, log);
  try {
    const statusText = job.kind === 'hls'
      ? await jsHls(jobId, job, S, base, fetcher, ac.signal, reportProgress, log)
      : await jsDash(jobId, job, S, base, fetcher, ac.signal, reportProgress, log);
    await sendBg({ type: 'job-done', jobId, statusText });
  } catch (e) {
    if (ac.signal.aborted || e?.name === 'AbortError') {
      await sendBg({ type: 'job-cancelled', jobId });
    } else {
      await sendBg({ type: 'job-error', jobId, message: e?.message || String(e) });
    }
  } finally {
    controllers.delete(jobId);
    updateKeepalive();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;
  if (msg.type === 'run-job') {
    sendResponse({ ok: true });
    runJob(msg.jobId, msg.job, msg.settings, msg.base);
  } else if (msg.type === 'cancel-job') {
    controllers.get(msg.jobId)?.abort();
    sendResponse({ ok: true });
  } else if (msg.type === 'revoke-blob') {
    if (blobUrls.has(msg.blobUrl)) {
      URL.revokeObjectURL(msg.blobUrl);
      blobUrls.delete(msg.blobUrl);
      updateKeepalive();
    }
    sendResponse({ ok: true });
  } else if (msg.type === 'list-variants') {
    (async () => {
      if (msg.kind === 'dash' && typeof msg.text === 'string') {
        const d = parseDash(msg.text, msg.url);
        return d.video.map(v => ({ index: v.index, id: v.id, height: v.height, bandwidth: v.bandwidth, label: label(v) }));
      }
      return listVariants(msg.url, msg.kind);
    })()
      .then(variants => sendResponse({ ok: true, variants }))
      .catch(e => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
});
