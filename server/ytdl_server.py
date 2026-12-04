#!/usr/bin/env python3
"""
reversex yt server backend (yt-dlp + ffmpeg).
Runs locally on Linux/Windows (default 127.0.0.1:8082) behind Nginx (/ytdl/)
so the Firefox extension can download max-quality video+audio with guaranteed sound.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import shutil
import subprocess
import tempfile
from urllib.parse import parse_qs, quote, urlparse

HOST = os.environ.get('YTDL_HOST', '127.0.0.1')
PORT = int(os.environ.get('YTDL_PORT', '8082'))


def find_bin(name):
    return shutil.which(name) or (f'/usr/local/bin/{name}' if os.path.exists(f'/usr/local/bin/{name}') else None)


def is_valid_http_url(url):
    try:
        p = urlparse(url)
        return p.scheme in ('http', 'https') and bool(p.netloc)
    except Exception:
        return False


def build_ytdlp_cmd(yt_dlp, url, quality, container, out_tpl):
    quality = str(quality or 'max')
    container = str(container or 'auto').lower()
    cmd = [yt_dlp, '--no-playlist', '--no-warnings']

    if container in ('m4a', 'mp3'):
        cmd += ['-f', 'ba/b', '-x', '--audio-format', container]
    else:
        fmt = 'bv*+ba/b' if quality == 'max' else f'bv*[height<={quality}]+ba/b[height<={quality}]/b'
        merge_fmt = 'mkv' if container == 'mkv' else ('webm' if container == 'webm' else 'mp4')
        cmd += ['-f', fmt, '--merge-output-format', merge_fmt]
        if merge_fmt == 'mp4':
            # Convert Opus/Vorbis to AAC so MP4 plays with sound on every player
            cmd += ['--postprocessor-args', 'Merger+ffmpeg:-c:v copy -c:a aac -b:a 192k']

    cmd += ['-o', out_tpl, url]
    return cmd


class YtdlHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _send_cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self._send_cors()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _norm_path(self):
        path = urlparse(self.path).path
        if path.startswith('/ytdl/'):
            path = path[5:]
        elif path == '/ytdl':
            path = '/'
        return path

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = self._norm_path()
        qs = parse_qs(parsed.query)

        if path == '/health':
            self._send_json(200, {
                'ok': True,
                'service': 'reversex-ytdl',
                'ytDlp': bool(find_bin('yt-dlp')),
                'ffmpeg': bool(find_bin('ffmpeg'))
            })
            return

        if path == '/formats':
            url = (qs.get('url') or [''])[0]
            if not is_valid_http_url(url):
                self._send_json(400, {'ok': False, 'error': 'Invalid URL'})
                return
            yt_dlp = find_bin('yt-dlp')
            if not yt_dlp:
                self._send_json(500, {'ok': False, 'error': 'yt-dlp not installed'})
                return
            proc = subprocess.run(
                [yt_dlp, '-J', '--no-playlist', '--no-warnings', url],
                capture_output=True, text=True, timeout=60, check=False
            )
            if proc.returncode != 0:
                self._send_json(502, {'ok': False, 'error': proc.stderr.strip() or 'yt-dlp failed'})
                return
            info = json.loads(proc.stdout)
            self._send_json(200, {
                'ok': True,
                'title': info.get('title', 'video'),
                'duration': info.get('duration', 0),
                'formats': [
                    {
                        'id': f.get('format_id'),
                        'ext': f.get('ext'),
                        'height': f.get('height') or 0,
                        'fps': f.get('fps') or 0,
                        'vcodec': f.get('vcodec'),
                        'acodec': f.get('acodec'),
                        'filesize': f.get('filesize') or f.get('filesize_approx') or 0
                    }
                    for f in info.get('formats', [])
                ]
            })
            return

        if path == '/download':
            params = {
                'url': (qs.get('url') or [''])[0],
                'quality': (qs.get('quality') or ['max'])[0],
                'container': (qs.get('container') or ['auto'])[0],
                'filename': (qs.get('filename') or ['video.mp4'])[0]
            }
            self._handle_download(params)
            return

        self._send_json(404, {'ok': False, 'error': 'Not found'})

    def do_POST(self):
        path = self._norm_path()
        if path != '/download':
            self._send_json(404, {'ok': False, 'error': 'Not found'})
            return
        length = int(self.headers.get('Content-Length') or '0')
        raw = self.rfile.read(min(length, 65536))
        try:
            params = json.loads(raw.decode('utf-8'))
        except Exception:
            self._send_json(400, {'ok': False, 'error': 'Invalid JSON'})
            return
        self._handle_download(params)

    def _handle_download(self, params):
        url = str(params.get('url') or '')
        if not is_valid_http_url(url):
            self._send_json(400, {'ok': False, 'error': 'Invalid URL'})
            return

        yt_dlp = find_bin('yt-dlp')
        if not yt_dlp:
            self._send_json(500, {'ok': False, 'error': 'yt-dlp not installed on server'})
            return

        quality = params.get('quality') or 'max'
        container = params.get('container') or 'auto'
        req_name = os.path.basename(str(params.get('filename') or 'video.mp4'))

        with tempfile.TemporaryDirectory(prefix='reversex_') as tmpdir:
            out_tpl = os.path.join(tmpdir, 'media.%(ext)s')
            cmd = build_ytdlp_cmd(yt_dlp, url, quality, container, out_tpl)
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800, check=False)
            if proc.returncode != 0:
                self._send_json(502, {'ok': False, 'error': proc.stderr.strip() or f'yt-dlp exit {proc.returncode}'})
                return

            files = [os.path.join(tmpdir, f) for f in os.listdir(tmpdir) if not f.endswith('.part')]
            if not files:
                self._send_json(500, {'ok': False, 'error': 'Output file not created'})
                return
            out_file = max(files, key=os.path.getsize)
            actual_ext = os.path.splitext(out_file)[1] or '.mp4'
            base = os.path.splitext(req_name)[0] or 'video'
            dl_name = f'{base}{actual_ext}'
            size = os.path.getsize(out_file)

            self.send_response(200)
            self._send_cors()
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(size))
            self.send_header('Content-Disposition', f"attachment; filename*=UTF-8''{quote(dl_name)}")
            self.end_headers()

            with open(out_file, 'rb') as fp:
                while True:
                    chunk = fp.read(262144)
                    if not chunk:
                        break
                    self.wfile.write(chunk)


if __name__ == '__main__':
    server = ThreadingHTTPServer((HOST, PORT), YtdlHandler)
    print(f'reversex yt server listening on http://{HOST}:{PORT}')
    server.serve_forever()
