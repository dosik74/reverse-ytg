#!/usr/bin/env python3
"""
reversex yt server backend (yt-dlp + ffmpeg).
Supports async job execution (/start -> /status/<id> -> /file/<id>) to avoid
Cloudflare 100s timeouts and provide live download/mux progress to the extension,
plus /formats metadata extraction (title, thumbnail, channel, formats).
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from urllib.parse import parse_qs, quote, urlparse

HOST = os.environ.get('YTDL_HOST', '127.0.0.1')
PORT = int(os.environ.get('YTDL_PORT', '8082'))
JOB_TTL_SECONDS = 1800

JOBS = {}
JOBS_LOCK = threading.Lock()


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
    cmd = [
        yt_dlp,
        '--no-playlist',
        '--no-warnings',
        '--newline',
        '--progress',
        '--progress-template',
        'download:PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s'
    ]

    if container in ('m4a', 'mp3'):
        cmd += ['-f', 'ba/b', '-x', '--audio-format', container]
    else:
        fmt = 'bv*+ba/b' if quality == 'max' else f'bv*[height<={quality}]+ba/b[height<={quality}]/b'
        merge_fmt = 'mkv' if container == 'mkv' else ('webm' if container == 'webm' else 'mp4')
        cmd += ['-f', fmt, '--merge-output-format', merge_fmt]
        if merge_fmt == 'mp4':
            # Re-encode Opus/Vorbis audio to AAC so MP4 plays with sound on all players
            cmd += ['--postprocessor-args', 'Merger+ffmpeg:-c:v copy -c:a aac -b:a 192k']

    cmd += ['-o', out_tpl, url]
    return cmd


def cleanup_expired_jobs():
    while True:
        time.sleep(120)
        now = time.time()
        to_remove = []
        with JOBS_LOCK:
            for jid, j in JOBS.items():
                if now - j['created_at'] > JOB_TTL_SECONDS and j['status'] in ('ready', 'error'):
                    to_remove.append((jid, j.get('tmpdir')))
            for jid, _ in to_remove:
                JOBS.pop(jid, None)
        for _, tmpdir in to_remove:
            if tmpdir:
                shutil.rmtree(tmpdir, ignore_errors=True)


def run_job_thread(job_id, params):
    yt_dlp = find_bin('yt-dlp')
    if not yt_dlp:
        with JOBS_LOCK:
            JOBS[job_id].update({'status': 'error', 'error': 'yt-dlp not installed on server'})
        return

    url = str(params.get('url') or '')
    quality = params.get('quality') or 'max'
    container = params.get('container') or 'auto'
    req_name = os.path.basename(str(params.get('filename') or 'video.mp4'))

    tmpdir = tempfile.mkdtemp(prefix='reversex_')
    with JOBS_LOCK:
        JOBS[job_id]['tmpdir'] = tmpdir

    out_tpl = os.path.join(tmpdir, 'media.%(ext)s')
    cmd = build_ytdlp_cmd(yt_dlp, url, quality, container, out_tpl)

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1
        )

        phase_num = 0
        last_lines = []
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            last_lines.append(line)
            if len(last_lines) > 12:
                last_lines.pop(0)

            if line.startswith('PROG|'):
                parts = line.split('|')
                pct_str = parts[1].strip().rstrip('%') if len(parts) > 1 else '0'
                speed_str = parts[2].strip() if len(parts) > 2 else ''
                eta_str = parts[3].strip() if len(parts) > 3 else ''
                try:
                    pct = float(pct_str)
                except ValueError:
                    pct = 0.0
                # Map download phase to 2%..88%
                overall = max(2, min(88, int(round(pct * 0.86)) + 2))
                with JOBS_LOCK:
                    JOBS[job_id].update({
                        'status': 'downloading',
                        'progress': overall,
                        'speed': speed_str if speed_str != 'N/A' else '',
                        'eta': eta_str if eta_str != 'N/A' else '',
                        'detail': f'Загрузка потока ({pct:.0f}%)'
                    })
            elif '[download] Destination:' in line:
                phase_num += 1
                label = 'Загрузка видео' if phase_num == 1 else 'Загрузка аудио'
                with JOBS_LOCK:
                    JOBS[job_id].update({'status': 'downloading', 'detail': label})
            elif '[Merger]' in line or '[ExtractAudio]' in line or '[ffmpeg]' in line or '[Fixup' in line:
                with JOBS_LOCK:
                    JOBS[job_id].update({
                        'status': 'muxing',
                        'progress': 92,
                        'speed': '',
                        'detail': 'Склейка видео и звука (ffmpeg)...'
                    })

        rc = proc.wait()
        if rc != 0:
            err_msg = ' | '.join(last_lines[-3:]) or f'yt-dlp exit {rc}'
            with JOBS_LOCK:
                JOBS[job_id].update({'status': 'error', 'error': err_msg})
            shutil.rmtree(tmpdir, ignore_errors=True)
            return

        files = [os.path.join(tmpdir, f) for f in os.listdir(tmpdir) if not f.endswith('.part')]
        if not files:
            with JOBS_LOCK:
                JOBS[job_id].update({'status': 'error', 'error': 'Выходной файл не создан'})
            shutil.rmtree(tmpdir, ignore_errors=True)
            return

        out_file = max(files, key=os.path.getsize)
        actual_ext = os.path.splitext(out_file)[1] or '.mp4'
        base = os.path.splitext(req_name)[0] or 'video'
        dl_name = f'{base}{actual_ext}'
        size = os.path.getsize(out_file)

        with JOBS_LOCK:
            JOBS[job_id].update({
                'status': 'ready',
                'progress': 100,
                'speed': '',
                'detail': 'Готово к сохранению',
                'file_path': out_file,
                'filename': dl_name,
                'filesize': size
            })
    except Exception as exc:
        with JOBS_LOCK:
            JOBS[job_id].update({'status': 'error', 'error': str(exc)})
        shutil.rmtree(tmpdir, ignore_errors=True)


class YtdlHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _send_cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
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

    def do_DELETE(self):
        path = self._norm_path()
        if path.startswith('/file/'):
            job_id = path[len('/file/'):].strip('/')
            with JOBS_LOCK:
                job = JOBS.pop(job_id, None)
            if job and job.get('tmpdir'):
                shutil.rmtree(job['tmpdir'], ignore_errors=True)
            self._send_json(200, {'ok': True})
            return
        self._send_json(404, {'ok': False, 'error': 'Not found'})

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
                [yt_dlp, '-J', '--no-playlist', '--no-warnings', '--skip-download', url],
                capture_output=True, text=True, timeout=45, check=False
            )
            if proc.returncode != 0:
                self._send_json(502, {'ok': False, 'error': proc.stderr.strip() or 'yt-dlp failed'})
                return
            info = json.loads(proc.stdout)

            # Collect unique video qualities (best bitrate per height)
            by_height = {}
            best_audio = None
            for f in info.get('formats', []):
                vcodec = f.get('vcodec') or 'none'
                acodec = f.get('acodec') or 'none'
                height = int(f.get('height') or 0)
                tbr = float(f.get('tbr') or 0)
                if vcodec != 'none' and height > 0:
                    prev = by_height.get(height)
                    if not prev or tbr > prev['tbr']:
                        by_height[height] = {
                            'id': f.get('format_id'),
                            'height': height,
                            'width': int(f.get('width') or 0),
                            'fps': int(f.get('fps') or 0),
                            'vcodec': vcodec.split('.')[0],
                            'tbr': tbr,
                            'filesize': int(f.get('filesize') or f.get('filesize_approx') or 0)
                        }
                elif acodec != 'none' and vcodec == 'none':
                    abr = float(f.get('abr') or f.get('tbr') or 0)
                    if not best_audio or abr > best_audio['abr']:
                        best_audio = {
                            'acodec': acodec.split('.')[0],
                            'abr': abr,
                            'filesize': int(f.get('filesize') or f.get('filesize_approx') or 0)
                        }

            qualities = sorted(by_height.values(), key=lambda x: x['height'], reverse=True)
            if best_audio:
                for q in qualities:
                    if q['filesize'] and best_audio['filesize']:
                        q['filesize'] += best_audio['filesize']
                    q['acodec'] = best_audio['acodec']

            thumbs = info.get('thumbnails') or []
            thumb_url = info.get('thumbnail') or (thumbs[-1].get('url') if thumbs else '')

            self._send_json(200, {
                'ok': True,
                'title': info.get('title', 'video'),
                'channel': info.get('channel') or info.get('uploader') or '',
                'channelUrl': info.get('channel_url') or info.get('uploader_url') or '',
                'thumbnail': thumb_url,
                'duration': int(info.get('duration') or 0),
                'qualities': qualities
            })
            return

        if path.startswith('/status/'):
            job_id = path[len('/status/'):].strip('/')
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job:
                    self._send_json(404, {'ok': False, 'error': 'Job not found'})
                    return
                resp = {
                    'ok': True,
                    'jobId': job_id,
                    'status': job['status'],
                    'progress': job['progress'],
                    'speed': job.get('speed', ''),
                    'eta': job.get('eta', ''),
                    'detail': job.get('detail', ''),
                    'filename': job.get('filename', ''),
                    'filesize': job.get('filesize', 0),
                    'error': job.get('error')
                }
            self._send_json(200, resp)
            return

        if path.startswith('/file/'):
            job_id = path[len('/file/'):].strip('/')
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job.get('status') != 'ready' or not job.get('file_path'):
                    self._send_json(404, {'ok': False, 'error': 'File not ready'})
                    return
                file_path = job['file_path']
                dl_name = job['filename']
                size = job['filesize']

            if not os.path.exists(file_path):
                self._send_json(404, {'ok': False, 'error': 'File expired'})
                return

            self.send_response(200)
            self._send_cors()
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(size))
            self.send_header('Content-Disposition', f"attachment; filename*=UTF-8''{quote(dl_name)}")
            self.end_headers()

            try:
                with open(file_path, 'rb') as fp:
                    while True:
                        chunk = fp.read(262144)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except BrokenPipeError:
                pass
            return

        self._send_json(404, {'ok': False, 'error': 'Not found'})

    def do_POST(self):
        path = self._norm_path()
        if path != '/start':
            self._send_json(404, {'ok': False, 'error': 'Not found'})
            return
        length = int(self.headers.get('Content-Length') or '0')
        raw = self.rfile.read(min(length, 65536))
        try:
            params = json.loads(raw.decode('utf-8'))
        except Exception:
            self._send_json(400, {'ok': False, 'error': 'Invalid JSON'})
            return

        url = str(params.get('url') or '')
        if not is_valid_http_url(url):
            self._send_json(400, {'ok': False, 'error': 'Invalid URL'})
            return

        job_id = uuid.uuid4().hex[:16]
        with JOBS_LOCK:
            JOBS[job_id] = {
                'id': job_id,
                'status': 'downloading',
                'progress': 1,
                'speed': '',
                'eta': '',
                'detail': 'Подготовка yt-dlp...',
                'filename': str(params.get('filename') or 'video.mp4'),
                'filesize': 0,
                'error': None,
                'created_at': time.time()
            }

        t = threading.Thread(target=run_job_thread, args=(job_id, params), daemon=True)
        t.start()
        self._send_json(200, {'ok': True, 'jobId': job_id})


if __name__ == '__main__':
    cleaner = threading.Thread(target=cleanup_expired_jobs, daemon=True)
    cleaner.start()
    server = ThreadingHTTPServer((HOST, PORT), YtdlHandler)
    print(f'reversex yt server listening on http://{HOST}:{PORT}')
    server.serve_forever()
