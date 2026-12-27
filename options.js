const ids = Object.keys(DEFAULTS);
const $ = id => document.getElementById(id);

function showMsg(text, isErr = false) {
  const el = $('msg');
  el.textContent = text;
  el.className = isErr ? 'err' : '';
}

getSettings().then(S => {
  ids.forEach(k => {
    const e = $(k);
    if (!e) return;
    if (e.type === 'checkbox') e.checked = !!S[k];
    else e.value = S[k];
  });
});

async function saveAll() {
  const o = {};
  ids.forEach(k => {
    const e = $(k);
    if (!e) return;
    if (e.type === 'checkbox') o[k] = e.checked;
    else if (e.type === 'number') o[k] = +e.value || DEFAULTS[k];
    else o[k] = e.value.trim();
  });
  await chrome.storage.sync.set(o);
  showMsg('已儲存');
}

$('save').onclick = saveAll;

$('openChromeDl').onclick = () => {
  chrome.tabs.create({ url: 'chrome://settings/downloads' });
};

$('browseDir').onclick = () => {
  const btn = $('browseDir');
  btn.disabled = true;
  showMsg('正在開啟系統資料夾選擇視窗…');
  let done = false;
  let port;
  try {
    port = chrome.runtime.connectNative($('host').value.trim() || DEFAULTS.host);
  } catch (e) {
    btn.disabled = false;
    showMsg('無法開啟（需先安裝 Native Host）：' + (e.message || e), true);
    return;
  }
  port.onMessage.addListener(async m => {
    done = true;
    btn.disabled = false;
    port.disconnect();
    if (m.type === 'picked_folder') {
      if (m.path) {
        $('nativePath').value = m.path;
        await saveAll();
        showMsg('已選擇並儲存：' + m.path);
      } else {
        showMsg('已取消選擇');
      }
    } else if (m.type === 'error') {
      showMsg(m.message || '開啟資料夾選擇視窗失敗', true);
    }
  });
  port.onDisconnect.addListener(() => {
    btn.disabled = false;
    if (!done) {
      showMsg('需先安裝 Native Host 才能使用瀏覽資料夾（或改勾選「每次下載前詢問存檔位置」）：' + (chrome.runtime.lastError?.message || '未安裝'), true);
    }
  });
  port.postMessage({ cmd: 'pick_folder', initial: $('nativePath').value.trim() });
};

$('test').onclick = () => {
  const port = chrome.runtime.connectNative($('host').value.trim() || DEFAULTS.host);
  let ok = false;
  port.onMessage.addListener(m => {
    ok = true;
    showMsg(m.ffmpeg ? '連線成功，' + m.ffmpeg : '連線成功，但找不到 ffmpeg', !m.ffmpeg);
    port.disconnect();
  });
  port.onDisconnect.addListener(() => {
    if (!ok) showMsg('失敗：' + (chrome.runtime.lastError?.message || '未知錯誤'), true);
  });
  port.postMessage({ cmd: 'ping' });
};
