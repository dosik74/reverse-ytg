import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHlsPlaylist, pickPreferredRendition } from '../lib/hls-parser.js';

test('parseHlsPlaylist parses master playlist with variants, audio languages, and subtitles', () => {
  const m3u8 = `
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="audio_en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Russian",LANGUAGE="ru",DEFAULT=YES,URI="audio_ru.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Russian Subs",LANGUAGE="ru",URI="subs_ru.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x2160,FRAME-RATE=60,CODECS="avc1.640033,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"
2160p/index.m3u8
  `;

  const parsed = parseHlsPlaylist(m3u8, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].height, 2160);
  assert.equal(parsed.variants[0].fps, 60);
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/hls/2160p/index.m3u8');

  const preferredAudio = pickPreferredRendition(parsed.audioTracks, 'ru,en');
  assert.equal(preferredAudio.language, 'ru');
  assert.equal(parsed.subtitleTracks[0].url, 'https://cdn.example.com/hls/subs_ru.vtt');
});

test('parseHlsPlaylist detects DRM SAMPLE-AES vs standard AES-128', () => {
  const aes128 = `
#EXTM3U
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"
#EXTINF:4.0,
seg10.ts
#EXT-X-ENDLIST
  `;
  const p1 = parseHlsPlaylist(aes128, 'https://cdn.example.com/live/pl.m3u8');
  assert.equal(p1.drmProtected, false);
  assert.equal(p1.segments[0].key.method, 'AES-128');
  assert.equal(p1.segments[0].key.ivBytes[15], 10);

  const drm = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://keyid",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:4.0,
seg1.ts
  `;
  const p2 = parseHlsPlaylist(drm, 'https://cdn.example.com/drm/pl.m3u8');
  assert.equal(p2.drmProtected, true);
  assert.equal(p2.drmSystem, 'FairPlay');
});
