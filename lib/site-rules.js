/**
 * Updateable stream recognition rules & host detectors.
 * Mimics Video DownloadHelper's dynamically updateable rules engine.
 */

export const BUILTIN_RULES = {
  version: '2026.12.01',
  updatedAt: '2026-12-01T00:00:00Z',
  rules: [
    {
      id: 'youtube-googlevideo',
      name: 'YouTube Adaptive VideoPlayback',
      hostPattern: '(^|\\.)googlevideo\\.com$',
      urlPattern: '/videoplayback\\?',
      kind: 'adaptive-pair',
      stripParams: ['range', 'rn', 'rbuf', 'ump', 'sabr'],
      extractItag: true,
      priority: 100
    },
    {
      id: 'youtube-page-hls',
      name: 'YouTube Live / HLS Manifest',
      hostPattern: '(^|\\.)googlevideo\\.com$|(^|\\.)youtube\\.com$',
      urlPattern: '\\.m3u8(\\?|$)|/api/manifest/hls_',
      kind: 'hls',
      priority: 95
    },
    {
      id: 'youtube-page-dash',
      name: 'YouTube DASH Manifest',
      hostPattern: '(^|\\.)googlevideo\\.com$|(^|\\.)youtube\\.com$',
      urlPattern: '/api/manifest/dash/|\\.mpd(\\?|$)',
      kind: 'dash',
      priority: 95
    },
    {
      id: 'vimeo-stream',
      name: 'Vimeo Progressive & Adaptive',
      hostPattern: '(^|\\.)vimeocdn\\.com$|(^|\\.)vimeo\\.com$',
      urlPattern: 'master\\.json|playlist\\.json|\\.m3u8|\\.mpd|\\.mp4',
      priority: 85
    },
    {
      id: 'twitch-hls',
      name: 'Twitch Usher HLS',
      hostPattern: '(^|\\.)ttvnw\\.net$|(^|\\.)twitch\\.tv$',
      urlPattern: '\\.m3u8(\\?|$)',
      kind: 'hls',
      priority: 85
    },
    {
      id: 'vk-video',
      name: 'VK Video Streams',
      hostPattern: '(^|\\.)vkuservideo\\.net$|(^|\\.)mycdn\\.me$|(^|\\.)vk\\.com$',
      urlPattern: '\\.m3u8|\\.mpd|\\.mp4',
      priority: 80
    },
    {
      id: 'rutube-hls',
      name: 'Rutube HLS / MP4',
      hostPattern: '(^|\\.)rutube\\.ru$|(^|\\.)rtbcdn\\.ru$',
      urlPattern: '\\.m3u8|\\.mp4',
      priority: 80
    },
    {
      id: 'tiktok-cdn',
      name: 'TikTok Media CDN',
      hostPattern: '(^|\\.)tiktokcdn\\.com$|(^|\\.)tiktokv\\.com$',
      urlPattern: '/video/tos/|\\.mp4',
      kind: 'direct',
      priority: 75
    }
  ],
  ignoreUrlPatterns: [
    'doubleclick\\.net',
    'googlesyndication\\.com',
    'google-analytics\\.com',
    '/favicon\\.ico$',
    '\\.(png|jpe?g|gif|webp|svg|woff2?|css|js)(\\?|$)'
  ]
};

/**
 * Common YouTube itag metadata table for instant resolution/codec labeling.
 */
export const YOUTUBE_ITAGS = {
  18: { height: 360, width: 640, fps: 30, vcodec: 'H.264', acodec: 'AAC', ext: 'mp4', hasVideo: true, hasAudio: true },
  22: { height: 720, width: 1280, fps: 30, vcodec: 'H.264', acodec: 'AAC', ext: 'mp4', hasVideo: true, hasAudio: true },
  134: { height: 360, width: 640, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  135: { height: 480, width: 854, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  136: { height: 720, width: 1280, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  137: { height: 1080, width: 1920, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  298: { height: 720, width: 1280, fps: 60, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  299: { height: 1080, width: 1920, fps: 60, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  138: { height: 2160, width: 3840, fps: 60, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  266: { height: 2160, width: 3840, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  614: { height: 1080, width: 1920, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  616: { height: 1080, width: 1920, fps: 30, vcodec: 'H.264', ext: 'mp4', hasVideo: true, hasAudio: false },
  243: { height: 360, width: 640, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  244: { height: 480, width: 854, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  247: { height: 720, width: 1280, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  248: { height: 1080, width: 1920, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  271: { height: 1440, width: 2560, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  313: { height: 2160, width: 3840, fps: 30, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  302: { height: 720, width: 1280, fps: 60, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  303: { height: 1080, width: 1920, fps: 60, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  308: { height: 1440, width: 2560, fps: 60, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  315: { height: 2160, width: 3840, fps: 60, vcodec: 'VP9', ext: 'webm', hasVideo: true, hasAudio: false },
  335: { height: 1080, width: 1920, fps: 60, vcodec: 'VP9 HDR', ext: 'webm', hasVideo: true, hasAudio: false },
  336: { height: 1440, width: 2560, fps: 60, vcodec: 'VP9 HDR', ext: 'webm', hasVideo: true, hasAudio: false },
  337: { height: 2160, width: 3840, fps: 60, vcodec: 'VP9 HDR', ext: 'webm', hasVideo: true, hasAudio: false },
  396: { height: 360, width: 640, fps: 30, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  397: { height: 480, width: 854, fps: 30, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  398: { height: 720, width: 1280, fps: 60, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  399: { height: 1080, width: 1920, fps: 60, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  400: { height: 1440, width: 2560, fps: 60, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  401: { height: 2160, width: 3840, fps: 60, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  571: { height: 4320, width: 7680, fps: 60, vcodec: 'AV1', ext: 'mp4', hasVideo: true, hasAudio: false },
  698: { height: 720, width: 1280, fps: 60, vcodec: 'AV1 HDR', ext: 'mp4', hasVideo: true, hasAudio: false },
  699: { height: 1080, width: 1920, fps: 60, vcodec: 'AV1 HDR', ext: 'mp4', hasVideo: true, hasAudio: false },
  700: { height: 1440, width: 2560, fps: 60, vcodec: 'AV1 HDR', ext: 'mp4', hasVideo: true, hasAudio: false },
  701: { height: 2160, width: 3840, fps: 60, vcodec: 'AV1 HDR', ext: 'mp4', hasVideo: true, hasAudio: false },
  139: { acodec: 'AAC', bitrate: 48000, ext: 'm4a', hasVideo: false, hasAudio: true },
  140: { acodec: 'AAC', bitrate: 128000, ext: 'm4a', hasVideo: false, hasAudio: true },
  141: { acodec: 'AAC', bitrate: 256000, ext: 'm4a', hasVideo: false, hasAudio: true },
  233: { acodec: 'AAC', bitrate: 48000, ext: 'm4a', hasVideo: false, hasAudio: true },
  234: { acodec: 'AAC', bitrate: 128000, ext: 'm4a', hasVideo: false, hasAudio: true },
  256: { acodec: 'AAC 5.1', bitrate: 192000, ext: 'm4a', hasVideo: false, hasAudio: true },
  258: { acodec: 'AAC 5.1', bitrate: 384000, ext: 'm4a', hasVideo: false, hasAudio: true },
  249: { acodec: 'Opus', bitrate: 50000, ext: 'webm', hasVideo: false, hasAudio: true },
  250: { acodec: 'Opus', bitrate: 70000, ext: 'webm', hasVideo: false, hasAudio: true },
  251: { acodec: 'Opus', bitrate: 160000, ext: 'webm', hasVideo: false, hasAudio: true }
};

/**
 * Validate a custom ruleset object before saving/applying it.
 * @param {any} data
 * @returns {{ valid: boolean, error?: string, ruleset?: object }}
 */
export function validateRuleset(data) {
  if (!data || typeof data !== 'object') {
    return { valid: false, error: 'Ruleset must be a JSON object' };
  }
  if (!Array.isArray(data.rules)) {
    return { valid: false, error: 'Ruleset must contain a "rules" array' };
  }
  for (const rule of data.rules) {
    if (!rule || typeof rule !== 'object' || !rule.id || !rule.urlPattern) {
      return { valid: false, error: 'Each rule requires "id" and "urlPattern"' };
    }
    try {
      new RegExp(rule.urlPattern, 'i');
      if (rule.hostPattern) new RegExp(rule.hostPattern, 'i');
    } catch (err) {
      return { valid: false, error: `Invalid regex in rule "${rule.id}": ${err.message}` };
    }
  }
  return {
    valid: true,
    ruleset: {
      version: String(data.version || 'custom'),
      updatedAt: data.updatedAt || new Date().toISOString(),
      rules: data.rules,
      ignoreUrlPatterns: Array.isArray(data.ignoreUrlPatterns)
        ? data.ignoreUrlPatterns
        : BUILTIN_RULES.ignoreUrlPatterns
    }
  };
}

/**
 * Compile a ruleset into fast RegExp matchers.
 * @param {object} ruleset
 */
export function compileRuleset(ruleset = BUILTIN_RULES) {
  const compiledRules = (ruleset.rules || []).map((r) => ({
    ...r,
    hostRegex: r.hostPattern ? new RegExp(r.hostPattern, 'i') : null,
    urlRegex: new RegExp(r.urlPattern, 'i')
  }));
  const ignoreRegexes = (ruleset.ignoreUrlPatterns || []).map((p) => {
    try {
      return new RegExp(p, 'i');
    } catch {
      return null;
    }
  }).filter(Boolean);

  return {
    version: ruleset.version,
    updatedAt: ruleset.updatedAt,
    match(urlStr) {
      for (const ig of ignoreRegexes) {
        if (ig.test(urlStr)) return { ignored: true, rule: null };
      }
      let host = '';
      try {
        host = new URL(urlStr).hostname;
      } catch {
        return { ignored: false, rule: null };
      }
      const sorted = [...compiledRules].sort((a, b) => (b.priority || 0) - (a.priority || 0));
      for (const r of sorted) {
        if (r.hostRegex && !r.hostRegex.test(host)) continue;
        if (r.urlRegex.test(urlStr)) return { ignored: false, rule: r };
      }
      return { ignored: false, rule: null };
    }
  };
}
