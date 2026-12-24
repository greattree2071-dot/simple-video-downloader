const fmt = n => n ? (n / 1048576).toFixed(1) + ' MB' : '';
document.getElementById('opt').onclick = () => chrome.runtime.openOptionsPage();
(async () => {
  const S = await getSettings();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const key = 'tab' + tab.id;
  const items = (await chrome.storage.session.get(key))[key] || [];
  const list = document.getElementById('list');
  list.textContent = items.length ? '' : '尚未偵測到影片(請先播放影片)';
  let host = ''; try { host = new URL(tab.url).hostname; } catch {}
  for (const it of items) {
    const div = document.createElement('div'); div.className = 'item';
    const row = document.createElement('div'); row.className = 'row';
    const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = it.kind.toUpperCase();
    const size = document.createElement('span'); size.textContent = fmt(it.size);
    const q = document.createElement('select'); q.hidden = it.kind === 'file';
    const f = document.createElement('select');
    for (const x of ['mp4', 'mkv', 'mp3']) f.append(new Option(x === 'mp3' ? 'mp3 (僅音訊, 需 native)' : x + (x === 'mkv' ? ' (需 native)' : ''), x));
    f.value = S.format;
    const btn = document.createElement('button'); btn.textContent = '下載';
    const url = document.createElement('div'); url.className = 'url'; url.textContent = it.url; url.title = it.url;
    row.append(tag, size, q, f, btn); div.append(row, url); list.append(div);

    let variants = [];
    if (it.kind !== 'file') {
      q.append(new Option('載入畫質…', ''));
      listVariants(it.url, it.kind).then(v => {
        variants = v; q.textContent = '';
        if (!v.length) q.append(new Option('預設', ''));
        v.forEach((x, i) => q.append(new Option(x.label, i)));
        if (S.quality === 'lowest' && v.length) q.value = v.length - 1;
      }).catch(e => { q.textContent = ''; q.append(new Option(e.message, '')); btn.disabled = true; });
    }
    btn.onclick = () => {
      const v = variants[+q.value] || null;
      const job = { url: it.url, kind: it.kind, title: tab.title, host, referer: tab.url, format: f.value,
        variant: v ? { index: v.index, url: v.url, id: v.id } : null };
      chrome.tabs.create({ url: chrome.runtime.getURL('download.html') + '#' + encodeURIComponent(JSON.stringify(job)) });
    };
  }
})();
