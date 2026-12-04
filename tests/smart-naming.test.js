import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDownloadFilename, renderSmartName, renderSubfolderPath, sanitizeSegment } from '../lib/smart-naming.js';
import { compileRuleset, BUILTIN_RULES, validateRuleset } from '../lib/site-rules.js';

test('sanitizeSegment removes unsafe filename characters and reserved names', () => {
  assert.equal(sanitizeSegment('My: Video <4K>?*'), 'My Video 4K');
  assert.equal(sanitizeSegment('CON'), '_CON');
  assert.equal(sanitizeSegment('...'), 'video');
});

test('renderSmartName substitutes tokens and strips empty brackets', () => {
  const out = renderSmartName('{title} [{quality}] ({fps}) ({lang})', {
    title: 'Test: Video/Demo',
    height: 2160,
    fps: 60,
    lang: ''
  });
  assert.equal(out, 'Test Video Demo [2160p] (60fps)');
});

test('renderSubfolderPath prevents path traversal and builds clean relative path', () => {
  const folder = renderSubfolderPath('../StreamForge/{domain}/../../{date}', {
    pageUrl: 'https://www.youtube.com/watch?v=123',
    now: new Date(2026, 11, 5)
  });
  assert.equal(folder, 'StreamForge/youtube.com/2026-12-05');
});

test('buildDownloadFilename combines subfolder, customName, and sanitized extension', () => {
  const path = buildDownloadFilename({
    customName: 'Custom Title.mkv',
    template: '{title}',
    subfolderTemplate: 'Videos/{domain}',
    ext: 'mp4',
    meta: { pageUrl: 'https://vimeo.com/123' }
  });
  assert.equal(path, 'Videos/vimeo.com/Custom Title.mp4');
});

test('site rules match YouTube videoplayback and validate custom ruleset', () => {
  const compiled = compileRuleset(BUILTIN_RULES);
  const yt = compiled.match('https://rr1---sn-abc.googlevideo.com/videoplayback?itag=137&range=0-1000');
  assert.equal(yt.ignored, false);
  assert.equal(yt.rule.id, 'youtube-googlevideo');

  const ad = compiled.match('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js');
  assert.equal(ad.ignored, true);

  const bad = validateRuleset({ rules: [{ id: 'x', urlPattern: '[' }] });
  assert.equal(bad.valid, false);
});
