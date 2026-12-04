#!/usr/bin/env python3
"""Optional Native Messaging Companion for StreamForge (Firefox).
Used only when the user enables companion fallback for YouTube SABR or yt-dlp downloads.
"""

import json
import os
import shutil
import struct
import subprocess
import sys


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    msg_len = struct.unpack('<I', raw_len)[0]
    data = sys.stdin.buffer.read(msg_len)
    return json.loads(data.decode('utf-8'))


def send_message(obj):
    encoded = json.dumps(obj).encode('utf-8')
    sys.stdout.buffer.write(struct.pack('<I', len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_download(msg):
    yt_dlp = shutil.which('yt-dlp')
    if not yt_dlp:
        return {'ok': False, 'error': 'yt-dlp не найден в PATH'}

    page_url = msg.get('pageUrl') or msg.get('url')
    if not page_url or not (page_url.startswith('http://') or page_url.startswith('https://')):
        return {'ok': False, 'error': 'Некорректный URL'}

    downloads_dir = os.path.join(os.path.expanduser('~'), 'Downloads')
    rel_filename = msg.get('filename') or 'video.mp4'
    safe_rel = os.path.normpath(rel_filename).lstrip('/\\')
    if safe_rel.startswith('..'):
        safe_rel = 'video.mp4'

    out_path = os.path.join(downloads_dir, safe_rel)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)

    quality = str(msg.get('quality') or 'max')
    container = str(msg.get('container') or 'auto').lower()
    if container in ('m4a', 'mp3'):
        fmt = 'ba/b'
        cmd = [yt_dlp, '--no-playlist', '-x', '--audio-format', container, '-o', out_path, page_url]
    else:
        fmt = 'bv*+ba/b' if quality == 'max' else f'bv*[height<={quality}]+ba/b[height<={quality}]/b'
        merge_fmt = 'mkv' if container == 'mkv' else ('webm' if container == 'webm' else 'mp4')
        cmd = [yt_dlp, '--no-playlist', '-f', fmt, '--merge-output-format', merge_fmt]
        if merge_fmt == 'mp4':
            # Re-encode Opus/Vorbis audio to AAC so Windows players always have sound
            cmd += ['--postprocessor-args', 'Merger+ffmpeg:-c:v copy -c:a aac -b:a 192k']
        cmd += ['-o', out_path, page_url]

    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return {'ok': False, 'error': proc.stderr.strip() or f'yt-dlp exit {proc.returncode}'}
    return {'ok': True, 'path': out_path}


def main():
    while True:
        msg = read_message()
        if msg is None:
            break
        action = msg.get('action')
        if action == 'ping':
            send_message({
                'ok': True,
                'version': '1.0.0',
                'ytDlp': bool(shutil.which('yt-dlp')),
                'ffmpeg': bool(shutil.which('ffmpeg'))
            })
        elif action == 'download':
            send_message(handle_download(msg))
        else:
            send_message({'ok': False, 'error': f'Unknown action: {action}'})


if __name__ == '__main__':
    main()
