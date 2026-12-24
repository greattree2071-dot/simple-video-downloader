const ids = Object.keys(DEFAULTS), $ = id => document.getElementById(id), msg = t => $('msg').textContent = t;
getSettings().then(S => ids.forEach(k => { const e = $(k); e.type === 'checkbox' ? e.checked = S[k] : e.value = S[k]; }));
$('save').onclick = async () => {
  const o = {};
  ids.forEach(k => { const e = $(k); o[k] = e.type === 'checkbox' ? e.checked : e.type === 'number' ? +e.value || DEFAULTS[k] : e.value; });
  await chrome.storage.sync.set(o); msg('已儲存');
};
$('test').onclick = () => {
  const port = chrome.runtime.connectNative($('host').value); let ok = false;
  port.onMessage.addListener(m => { ok = true; msg(m.ffmpeg ? '連線成功,' + m.ffmpeg : '連線成功,但找不到 ffmpeg'); port.disconnect(); });
  port.onDisconnect.addListener(() => { if (!ok) msg('失敗:' + (chrome.runtime.lastError?.message || '未知錯誤')); });
  port.postMessage({ cmd: 'ping' });
};
