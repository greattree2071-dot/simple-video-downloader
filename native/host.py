#!/usr/bin/env python3
"""Native Messaging host:以 ffmpeg 下載 / 合併 HLS、DASH 與一般影片。"""
import sys, struct, json, subprocess, shutil, os, re, threading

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
    root = os.path.realpath(os.path.join(os.path.expanduser('~'), 'Downloads'))
    folder = os.path.realpath(os.path.join(root, m.get('folder') or ''))
    if os.path.commonpath([root, folder]) != root:
        return send({'type': 'error', 'message': '資料夾必須位於 ~/Downloads 之下'})
    os.makedirs(folder, exist_ok=True)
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
        elif cmd == 'download':
            threading.Thread(target=download, args=(m,), daemon=True).start()
        elif cmd == 'cancel' and proc:
            proc.terminate()
    if proc:   # 瀏覽器關閉連線:終止 ffmpeg
        proc.terminate()

if __name__ == '__main__':
    main()
