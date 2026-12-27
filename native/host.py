#!/usr/bin/env python3
"""Native Messaging host:以 ffmpeg 下載 / 合併 HLS、DASH 與一般影片。"""
import sys, struct, json, subprocess, shutil, os, re, threading, platform

proc = None
lock = threading.Lock()

def read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    return json.loads(sys.stdin.buffer.read(struct.unpack('=I', raw)[0]))

def send(o):
    b = json.dumps(o).encode()
    with lock:
        sys.stdout.buffer.write(struct.pack('=I', len(b)) + b)
        sys.stdout.buffer.flush()

def secs(h, m, s):
    return int(h) * 3600 + int(m) * 60 + float(s)

def unique(path):
    root, ext = os.path.splitext(path); n = 1
    while os.path.exists(path):
        path = f'{root} ({n}){ext}'; n += 1
    return path

def ffmpeg_version(ff):
    try:
        return subprocess.run([ff, '-version'], capture_output=True, text=True).stdout.splitlines()[0]
    except Exception:
        return None

def resolve_save_dir(m):
    save_dir = (m.get('save_dir') or '').strip()
    if save_dir:
        if '\x00' in save_dir:
            raise ValueError('下載路徑格式不合法')
        return os.path.abspath(os.path.expandvars(os.path.expanduser(save_dir)))
    root = os.path.realpath(os.path.join(os.path.expanduser('~'), 'Downloads'))
    folder = os.path.realpath(os.path.join(root, m.get('folder') or ''))
    if os.path.commonpath([root, folder]) != root:
        raise ValueError('相對子資料夾必須位於 ~/Downloads 之下')
    return folder

def pick_folder(initial=''):
    system = platform.system()
    try:
        if system == 'Darwin':
            r = subprocess.run(
                ['osascript', '-e', 'POSIX path of (choose folder with prompt "選擇影片下載資料夾")'],
                capture_output=True, text=True
            )
            return r.stdout.strip().rstrip('/') if r.returncode == 0 else None
        if system == 'Windows':
            ps = (
                'Add-Type -AssemblyName System.Windows.Forms; '
                '$f = New-Object System.Windows.Forms.FolderBrowserDialog; '
                '$f.Description = "選擇影片下載資料夾"; '
                '$f.ShowNewFolderButton = $true; '
                'if ($f.ShowDialog() -eq "OK") { [Console]::Out.Write($f.SelectedPath) }'
            )
            r = subprocess.run(['powershell', '-NoProfile', '-STA', '-Command', ps], capture_output=True, text=True)
            if r.returncode == 0:
                return r.stdout.strip() or None
        else:
            if shutil.which('zenity'):
                r = subprocess.run(['zenity', '--file-selection', '--directory', '--title=選擇影片下載資料夾'], capture_output=True, text=True)
                return r.stdout.strip() if r.returncode == 0 else None
            if shutil.which('kdialog'):
                r = subprocess.run(['kdialog', '--getexistingdirectory', os.path.expanduser('~')], capture_output=True, text=True)
                return r.stdout.strip() if r.returncode == 0 else None
        # 後備:tkinter 內建資料夾選擇器
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        p = filedialog.askdirectory(title='選擇影片下載資料夾', initialdir=initial or os.path.expanduser('~'))
        root.destroy()
        return p or None
    except Exception as e:
        raise RuntimeError(f'無法開啟資料夾選擇視窗: {e}')

def reveal_file(path):
    if not path or '\x00' in path:
        return False
    p = os.path.abspath(os.path.expanduser(path))
    target = p if os.path.exists(p) else os.path.dirname(p)
    if not target or not os.path.exists(target):
        return False
    system = platform.system()
    if system == 'Windows':
        if os.path.isfile(target):
            subprocess.Popen(['explorer', '/select,' + os.path.normpath(target)])
        else:
            subprocess.Popen(['explorer', os.path.normpath(target)])
    elif system == 'Darwin':
        subprocess.Popen(['open', '-R', target] if os.path.isfile(target) else ['open', target])
    else:
        subprocess.Popen(['xdg-open', os.path.dirname(target) if os.path.isfile(target) else target])
    return True

def download(m):
    global proc
    ff = shutil.which('ffmpeg')
    if not ff:
        return send({'type': 'error', 'message': '找不到 ffmpeg,請先安裝並加入 PATH'})
    url = m.get('url', '')
    if not re.match(r'^https?://', url):
        return send({'type': 'error', 'message': '只允許 http(s) 網址'})
    fmt = m.get('format', 'mp4')
    if fmt not in ('mp4', 'mkv', 'mp3'):
        return send({'type': 'error', 'message': '不支援的格式'})
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', os.path.basename(m.get('name') or 'video')) or 'video'
    try:
        folder = resolve_save_dir(m)
        os.makedirs(folder, exist_ok=True)
    except Exception as e:
        return send({'type': 'error', 'message': f'無法建立下載資料夾: {e}'})
    out = unique(os.path.join(folder, f'{name}.{fmt}'))

    raw_hdrs = m.get('headers') or {}
    ua = raw_hdrs.get('User-Agent') or ''
    hdr = ''.join(f'{k}: {v}\r\n' for k, v in raw_hdrs.items()
                  if k.lower() != 'user-agent' and v and re.fullmatch(r'[A-Za-z-]+', k)
                  and '\n' not in str(v) and '\r' not in str(v))
    cmd = [ff, '-hide_banner', '-nostdin', '-y', '-protocol_whitelist', 'http,https,tcp,tls,crypto']
    if ua and '\n' not in str(ua) and '\r' not in str(ua):
        cmd += ['-user_agent', str(ua)]
    if hdr:
        cmd += ['-headers', hdr]
    cmd += ['-i', url]
    v = m.get('variant')
    kind = m.get('kind')
    if fmt == 'mp3':
        cmd += ['-vn', '-c:a', 'libmp3lame', '-q:a', '2']
        if isinstance(v, int) and kind == 'hls':
            cmd[cmd.index('-vn'):cmd.index('-vn')] = ['-map', f'0:p:{v}']
    else:
        if isinstance(v, int):
            if kind == 'hls':      # HLS demuxer: program id = variant index
                cmd += ['-map', f'0:p:{v}']
            elif kind == 'dash':   # 依 MPD 順序選第 v 個視訊,搭配第一個音訊
                cmd += ['-map', f'0:v:{v}', '-map', '0:a:0?']
        cmd += ['-sn', '-c', 'copy']
        if fmt == 'mp4':
            cmd += ['-movflags', '+faststart']
    cmd.append(out)

    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    total, tail, buf = 0, '', b''
    while True:
        ch = proc.stderr.read(1)
        if not ch:
            break
        if ch not in (b'\r', b'\n'):
            buf += ch; continue
        line = buf.decode('utf-8', 'ignore'); buf = b''
        tail = (tail + line + '\n')[-600:]
        d = re.search(r'Duration: (\d+):(\d+):([\d.]+)', line)
        if d and not total:
            total = secs(*d.groups())
        t = re.search(r'time=(\d+):(\d+):([\d.]+)', line)
        if t and total:
            send({'type': 'progress', 'percent': min(99.9, secs(*t.groups()) / total * 100)})
    code = proc.wait(); proc = None
    if code == 0:
        send({'type': 'done', 'path': out})
    else:
        if os.path.exists(out) and os.path.getsize(out) == 0:
            os.remove(out)
        send({'type': 'error', 'message': f'ffmpeg 失敗 (code {code}): {tail.strip()}'})

def main():
    while True:
        m = read()
        if m is None:
            break
        cmd = m.get('cmd')
        if cmd == 'ping':
            ff = shutil.which('ffmpeg')
            send({'type': 'pong', 'ffmpeg': ffmpeg_version(ff) if ff else None})
        elif cmd == 'pick_folder':
            def _pick(init_dir):
                try:
                    send({'type': 'picked_folder', 'path': pick_folder(init_dir)})
                except Exception as e:
                    send({'type': 'error', 'message': str(e)})
            threading.Thread(target=_pick, args=(m.get('initial') or '',), daemon=True).start()
        elif cmd == 'reveal_file':
            ok = reveal_file(m.get('path') or '')
            send({'type': 'revealed', 'ok': ok})
        elif cmd == 'download':
            threading.Thread(target=download, args=(m,), daemon=True).start()
        elif cmd == 'cancel' and proc:
            proc.terminate()
    if proc:   # 瀏覽器關閉連線:終止 ffmpeg
        proc.terminate()

if __name__ == '__main__':
    main()
