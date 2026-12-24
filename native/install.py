#!/usr/bin/env python3
"""用法: python3 install.py <擴充功能ID> [chrome|chromium|edge|brave]"""
import sys, os, json, platform

NAME = 'com.simple.videodownloader'
if len(sys.argv) < 2:
    sys.exit(__doc__)
ext_id, browser = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else 'chrome')
here = os.path.dirname(os.path.abspath(__file__))
system = platform.system()
host = os.path.join(here, 'host.bat' if system == 'Windows' else 'host.py')
manifest = {'name': NAME, 'description': 'Simple Video Downloader ffmpeg host', 'path': host,
            'type': 'stdio', 'allowed_origins': [f'chrome-extension://{ext_id}/']}
home = os.path.expanduser('~')
dirs = {
    'Linux': {'chrome': '.config/google-chrome', 'chromium': '.config/chromium', 'edge': '.config/microsoft-edge',
              'brave': '.config/BraveSoftware/Brave-Browser'},
    'Darwin': {'chrome': 'Library/Application Support/Google/Chrome', 'chromium': 'Library/Application Support/Chromium',
               'edge': 'Library/Application Support/Microsoft Edge', 'brave': 'Library/Application Support/BraveSoftware/Brave-Browser'},
}
if system == 'Windows':
    import winreg
    path = os.path.join(here, NAME + '.json')
    json.dump(manifest, open(path, 'w'), indent=2)
    reg = {'chrome': r'Google\Chrome', 'chromium': 'Chromium', 'edge': r'Microsoft\Edge', 'brave': r'BraveSoftware\Brave-Browser'}[browser]
    k = winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf'Software\{reg}\NativeMessagingHosts\{NAME}')
    winreg.SetValueEx(k, '', 0, winreg.REG_SZ, path)
else:
    d = os.path.join(home, dirs[system][browser], 'NativeMessagingHosts')
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, NAME + '.json')
    json.dump(manifest, open(path, 'w'), indent=2)
    os.chmod(os.path.join(here, 'host.py'), 0o755)
print('已安裝:', path)
