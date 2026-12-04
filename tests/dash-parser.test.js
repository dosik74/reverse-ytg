import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDashManifest, parseIsoDuration } from '../lib/dash-parser.js';

test('parseIsoDuration parses PT1H2M3.5S', () => {
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
});

test('parseDashManifest parses SegmentTemplate + SegmentTimeline and sorts highest quality first', () => {
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Number%04d$.m4s" startNumber="1">
        <SegmentTimeline>
          <S t="0" d="4000" r="2" />
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="720" width="1280" height="720" bandwidth="2500000" codecs="avc1.4d401f" />
      <Representation id="1080" width="1920" height="1080" bandwidth="5000000" frameRate="60/1" codecs="avc1.64002a" />
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio" lang="ru">
      <Representation id="aud_ru" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>audio_ru.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/dash/manifest.mpd');
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.videoTracks.length, 2);
  assert.equal(parsed.videoTracks[0].height, 1080);
  assert.equal(parsed.videoTracks[0].fps, 60);
  assert.equal(parsed.videoTracks[0].initUrl, 'https://cdn.example.com/dash/init-1080.mp4');
  assert.equal(parsed.videoTracks[0].segments.length, 3);
  assert.equal(parsed.videoTracks[0].segments[2].url, 'https://cdn.example.com/dash/chunk-1080-0003.m4s');
  assert.equal(parsed.audioTracks[0].lang, 'ru');
  assert.equal(parsed.audioTracks[0].segments[0].url, 'https://cdn.example.com/dash/audio_ru.mp4');
});

test('parseDashManifest flags Widevine ContentProtection as DRM', () => {
  const mpd = `
<MPD mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
      <Representation id="v1" width="1920" height="1080" bandwidth="4000000">
        <BaseURL>enc.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/drm.mpd');
  assert.equal(parsed.drmProtected, true);
  assert.equal(parsed.drmSystem, 'Widevine');
});
