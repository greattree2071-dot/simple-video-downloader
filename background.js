importScripts('lib.js');
const VIDEO_EXT = /\.(mp4|webm|m4v|mov|mkv|m3u8|mpd)(\?|#|$)/i;
const VIDEO_MIME = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml))/i;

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
async function addItem(tabId, item) {
  if (tabId < 0 || await blacklisted(tabId)) return;
  const key = 'tab' + tabId;
  const data = (await chrome.storage.session.get(key))[key] || [];
  if (data.some(d => d.url === item.url)) return;
  data.push(item);
  await chrome.storage.session.set({ [key]: data });
  chrome.action.setBadgeText({ tabId, text: String(data.length) });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#d33' });
}
chrome.webRequest.onHeadersReceived.addListener(d => {
  const h = d.responseHeaders || [];
  const get = n => (h.find(x => x.name.toLowerCase() === n) || {}).value || '';
  const mime = get('content-type'), size = parseInt(get('content-length') || '0', 10);
  if (!(VIDEO_MIME.test(mime) || VIDEO_EXT.test(d.url))) return;
  if (/\.(ts|m4s)(\?|$)/i.test(d.url)) return;
  const kind = kindOf(d.url, mime);
  if (kind === 'file' && size && size < 100 * 1024) return;
  addItem(d.tabId, { url: d.url, kind, mime, size, time: Date.now() });
}, { urls: ['<all_urls>'] }, ['responseHeaders']);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'found' && sender.tab)
    addItem(sender.tab.id, { url: msg.url, kind: kindOf(msg.url, ''), mime: '', size: 0, time: Date.now() });
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) {
    chrome.storage.session.remove('tab' + tabId);
    chrome.action.setBadgeText({ tabId, text: '' });
  }
});
chrome.tabs.onRemoved.addListener(tabId => chrome.storage.session.remove('tab' + tabId));
