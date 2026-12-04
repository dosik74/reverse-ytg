/**
 * Network & DOM media stream detector using webRequest + site rules + manifest pre-parser.
 */

import {
  AUDIO_MIME_PREFIXES,
  DASH_MIMES,
  HLS_MIMES,
  MANIFEST_EXTENSIONS,
  MEDIA_EXTENSIONS,
  SEGMENT_EXTENSIONS,
  STREAM_KIND,
  SUBTITLE_EXTENSIONS,
  SUBTITLE_MIMES,
  VIDEO_MIME_PREFIXES
} from '../lib/constants.js';
import { parseDashManifest } from '../lib/dash-parser.js';
import { parseHlsPlaylist } from '../lib/hls-parser.js';
import { BUILTIN_RULES, YOUTUBE_ITAGS, compileRuleset } from '../lib/site-rules.js';

function getUrlExt(urlStr) {
  try {
    const p = new URL(urlStr).pathname;
    const last = p.split('/').pop() || '';
    const dot = last.lastIndexOf('.');
    return dot > 0 ? last.slice(dot + 1).toLowerCase() : '';
  } catch {
    return '';
  }
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name && h.name.toLowerCase() === target) return h.value || '';
  }
  return '';
}

function stripYoutubeParams(urlStr, stripList = ['range', 'rn', 'rbuf', 'ump', 'sabr']) {
  try {
    const u = new URL(urlStr);
    const itag = Number(u.searchParams.get('itag')) || 0;
    const clen = Number(u.searchParams.get('clen')) || 0;
    const dur = Number(u.searchParams.get('dur')) || 0;
    const mime = u.searchParams.get('mime') || '';
    const isSabr = u.searchParams.get('sabr') === '1' || u.searchParams.get('ump') === '1';

    for (const p of stripList) u.searchParams.delete(p);
    return {
      cleanUrl: u.toString(),
      itag,
      clen,
      dur,
      mime,
      isSabr,
      key: `yt:${itag}:${u.searchParams.get('ei') || u.searchParams.get('id') || u.pathname}`
    };
  } catch {
    return null;
  }
}

function extractVideoNavigationKey(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.hostname.includes('youtube.com')) {
      if (u.pathname === '/watch') return `yt:watch:${u.searchParams.get('v') || ''}`;
      if (u.pathname.startsWith('/shorts/')) return `yt:shorts:${u.pathname}`;
      if (u.pathname.startsWith('/live/')) return `yt:live:${u.pathname}`;
    }
    return `${u.origin}${u.pathname}${u.search}`;
  } catch {
    return urlStr;
  }
}

export class MediaDetector {
  constructor({ getSettings, onTabUpdated }) {
    this.getSettings = getSettings;
    this.onTabUpdated = onTabUpdated;
    this.rules = compileRuleset(BUILTIN_RULES);
    this.tabStreams = new Map(); // tabId -> Map<id, streamObj>
    this.tabMeta = new Map(); // tabId -> { title, pageUrl, videoId, subtitles[] }
    this.reqHeaders = new Map(); // requestId -> { referer, origin }
    this.manifestCache = new Map(); // url -> parsedManifest
  }

  setRuleset(ruleset) {
    this.rules = compileRuleset(ruleset);
  }

  ensureTab(tabId) {
    if (!this.tabStreams.has(tabId)) this.tabStreams.set(tabId, new Map());
    if (!this.tabMeta.has(tabId)) {
      this.tabMeta.set(tabId, {
        title: 'video',
        pageUrl: '',
        videoId: '',
        thumbnail: '',
        channelName: '',
        channelAvatar: '',
        duration: 0,
        subtitles: []
      });
    }
    return this.tabStreams.get(tabId);
  }

  clearTab(tabId) {
    this.tabStreams.delete(tabId);
    this.tabMeta.delete(tabId);
    this.onTabUpdated?.(tabId);
  }

  updateTabInfo(tabId, { title, pageUrl, videoId, thumbnail, channelName, channelAvatar, duration }) {
    this.ensureTab(tabId);
    const meta = this.tabMeta.get(tabId);
    if (pageUrl) {
      if (meta.pageUrl && meta.pageUrl !== pageUrl) {
        if (extractVideoNavigationKey(meta.pageUrl) !== extractVideoNavigationKey(pageUrl)) {
          this.tabStreams.set(tabId, new Map());
          meta.subtitles = [];
          meta.thumbnail = '';
          meta.channelName = '';
          meta.channelAvatar = '';
          meta.duration = 0;
        }
      }
      meta.pageUrl = pageUrl;
    }
    if (title) {
      meta.title = title;
      const map = this.tabStreams.get(tabId);
      if (map) {
        for (const s of map.values()) {
          if (!s.title || s.title === 'video' || s.title === 'YouTube Video' || s.title === 'YouTube') {
            s.title = title;
          }
        }
      }
    }
    if (videoId) meta.videoId = videoId;
    if (thumbnail) meta.thumbnail = thumbnail;
    if (channelName) meta.channelName = channelName;
    if (channelAvatar) meta.channelAvatar = channelAvatar;
    if (duration) meta.duration = duration;
    this.onTabUpdated?.(tabId);
  }

  ingestContentMetadata(tabId, payload) {
    if (tabId < 0 || !payload) return;
    this.updateTabInfo(tabId, {
      title: payload.title,
      pageUrl: payload.pageUrl,
      videoId: payload.videoId,
      thumbnail: payload.thumbnail,
      channelName: payload.channelName,
      channelAvatar: payload.channelAvatar,
      duration: payload.duration
    });
    const meta = this.tabMeta.get(tabId);
    const map = this.ensureTab(tabId);

    if (Array.isArray(payload.subtitles)) {
      const seenSub = new Set(meta.subtitles.map((s) => s.url));
      for (const s of payload.subtitles) {
        if (!s.url || seenSub.has(s.url)) continue;
        seenSub.add(s.url);
        meta.subtitles.push(s);
        this.addStream(tabId, {
          id: `sub:${s.url}`,
          url: s.url,
          kind: STREAM_KIND.SUBTITLE,
          protocol: 'SUB',
          ext: s.url.includes('vtt') ? 'vtt' : 'srt',
          lang: s.lang || 'und',
          qualityLabel: s.label || s.lang || 'Subtitles',
          title: meta.title,
          pageUrl: meta.pageUrl,
          isAudioOnly: false,
          isSubtitle: true
        });
      }
    }

    if (Array.isArray(payload.media)) {
      for (const m of payload.media) {
        const ext = getUrlExt(m.url) || (m.isAudioOnly ? 'm4a' : 'mp4');
        if (SEGMENT_EXTENSIONS.has(ext)) continue;
        const kind = ext === 'm3u8'
          ? STREAM_KIND.HLS
          : ext === 'mpd'
            ? STREAM_KIND.DASH
            : m.isAudioOnly
              ? STREAM_KIND.AUDIO
              : STREAM_KIND.DIRECT;
        this.addStream(tabId, {
          id: `dom:${m.url}`,
          url: m.url,
          kind,
          protocol: kind.toUpperCase(),
          ext,
          width: m.width || 0,
          height: m.height || 0,
          qualityLabel: m.height ? `${m.height}p` : (m.isAudioOnly ? 'Audio' : 'Direct'),
          isAudioOnly: Boolean(m.isAudioOnly),
          title: meta.title,
          pageUrl: meta.pageUrl,
          hasVideo: !m.isAudioOnly,
          hasAudio: true
        });
        if (kind === STREAM_KIND.HLS || kind === STREAM_KIND.DASH) {
          this.inspectManifest(tabId, m.url, kind);
        }
      }
    }

    if (Array.isArray(payload.ytFormats)) {
      for (const f of payload.ytFormats) {
        const ytInfo = YOUTUBE_ITAGS[f.itag] || {};
        const ext = f.mimeType.includes('webm') ? 'webm' : (f.isAudio && !f.isVideo ? 'm4a' : 'mp4');
        this.addStream(tabId, {
          id: `yt:${f.itag}:${meta.videoId || f.url.slice(0, 48)}`,
          url: f.url,
          kind: f.isAdaptive ? STREAM_KIND.ADAPTIVE_PAIR : STREAM_KIND.DIRECT,
          protocol: 'YT',
          itag: f.itag,
          ext,
          mimeType: f.mimeType,
          codecs: f.codecs || ytInfo.vcodec || ytInfo.acodec || '',
          width: f.width || ytInfo.width || 0,
          height: f.height || ytInfo.height || 0,
          fps: f.fps || ytInfo.fps || 0,
          bitrate: f.bitrate || ytInfo.bitrate || 0,
          sizeBytes: f.contentLength || 0,
          qualityLabel: f.qualityLabel || (f.height ? `${f.height}p` : (f.isAudio ? `${Math.round((f.bitrate || 128000) / 1000)}kbps` : 'auto')),
          hasVideo: f.isVideo,
          hasAudio: f.isAudio,
          isAudioOnly: f.isAudio && !f.isVideo,
          isAdaptiveTrack: f.isAdaptive,
          title: meta.title,
          pageUrl: meta.pageUrl
        });
      }
    }

    if (Array.isArray(payload.perfUrls)) {
      for (const pUrl of payload.perfUrls) {
        this.recordYoutubePlaybackUrl(tabId, pUrl, 'GET', {});
      }
    }

    if (map.size > 0) this.onTabUpdated?.(tabId);
  }

  recordYoutubePlaybackUrl(tabId, url, method = 'GET', reqMeta = {}, fallbackMime = '', fallbackSize = 0, stripParams = ['range', 'rn', 'rbuf', 'ump', 'sabr']) {
    const yt = stripYoutubeParams(url, stripParams);
    if (!yt) return;
    const info = YOUTUBE_ITAGS[yt.itag] || {};
    const isAudio = (info.hasAudio && !info.hasVideo) || yt.mime.startsWith('audio/');
    const isVideo = info.hasVideo || yt.mime.startsWith('video/');
    if (!isAudio && !isVideo) return;

    const codecLabel = info.vcodec || info.acodec || '';
    const streamExt = info.ext || (yt.mime.includes('webm') ? 'webm' : (isAudio ? 'm4a' : 'mp4'));

    this.addStream(tabId, {
      id: yt.key,
      url: yt.cleanUrl,
      kind: (info.hasVideo && info.hasAudio) ? STREAM_KIND.DIRECT : STREAM_KIND.ADAPTIVE_PAIR,
      protocol: yt.isSabr && method === 'POST' ? 'YT-SABR' : 'YT',
      itag: yt.itag,
      ext: streamExt,
      mimeType: yt.mime || fallbackMime,
      codecs: codecLabel,
      width: info.width || 0,
      height: info.height || 0,
      fps: info.fps || 0,
      bitrate: info.bitrate || 0,
      sizeBytes: yt.clen || fallbackSize || 0,
      duration: yt.dur || 0,
      qualityLabel: info.height ? `${info.height}p` : (isAudio ? `${Math.round((info.bitrate || 128000) / 1000)}kbps` : 'YT'),
      hasVideo: isVideo,
      hasAudio: isAudio || (info.hasVideo && info.hasAudio),
      isAudioOnly: isAudio && !isVideo,
      isAdaptiveTrack: !(info.hasVideo && info.hasAudio),
      isSabrOnly: yt.isSabr && method === 'POST',
      headers: reqMeta
    });
  }

  handleBeforeSendHeaders(details) {
    if (details.tabId < 0) return;
    const referer = getHeader(details.requestHeaders, 'referer');
    const origin = getHeader(details.requestHeaders, 'origin');
    if (referer || origin) {
      this.reqHeaders.set(details.requestId, { referer, origin });
      if (this.reqHeaders.size > 2000) {
        const firstKey = this.reqHeaders.keys().next().value;
        this.reqHeaders.delete(firstKey);
      }
    }
  }

  handleHeadersReceived(details) {
    const { tabId, url, statusCode, responseHeaders, method, requestId } = details;
    if (tabId < 0 || statusCode < 200 || statusCode >= 400) return;

    const reqMeta = this.reqHeaders.get(requestId) || {};
    this.reqHeaders.delete(requestId);

    const ruleMatch = this.rules.match(url);
    if (ruleMatch.ignored) return;

    const contentType = getHeader(responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
    const contentLength = Number(getHeader(responseHeaders, 'content-length')) || 0;
    const ext = getUrlExt(url);
    const settings = this.getSettings();

    // YouTube videoplayback rule
    if (ruleMatch.rule?.id === 'youtube-googlevideo') {
      this.recordYoutubePlaybackUrl(tabId, url, method, reqMeta, contentType, contentLength, ruleMatch.rule.stripParams);
      return;
    }

    // HLS Manifest
    if (HLS_MIMES.has(contentType) || ext === 'm3u8' || ruleMatch.rule?.kind === 'hls') {
      this.addStream(tabId, {
        id: `hls:${url}`,
        url,
        kind: STREAM_KIND.HLS,
        protocol: 'HLS',
        ext: 'mp4',
        mimeType: contentType || 'application/vnd.apple.mpegurl',
        qualityLabel: 'HLS Auto',
        hasVideo: true,
        hasAudio: true,
        headers: reqMeta
      });
      this.inspectManifest(tabId, url, STREAM_KIND.HLS, reqMeta);
      return;
    }

    // DASH Manifest
    if (DASH_MIMES.has(contentType) || ext === 'mpd' || ruleMatch.rule?.kind === 'dash') {
      this.addStream(tabId, {
        id: `dash:${url}`,
        url,
        kind: STREAM_KIND.DASH,
        protocol: 'DASH',
        ext: 'mp4',
        mimeType: contentType || 'application/dash+xml',
        qualityLabel: 'DASH Auto',
        hasVideo: true,
        hasAudio: true,
        headers: reqMeta
      });
      this.inspectManifest(tabId, url, STREAM_KIND.DASH, reqMeta);
      return;
    }

    // Subtitles
    if (SUBTITLE_MIMES.has(contentType) || SUBTITLE_EXTENSIONS.has(ext)) {
      this.addStream(tabId, {
        id: `sub:${url}`,
        url,
        kind: STREAM_KIND.SUBTITLE,
        protocol: 'SUB',
        ext: SUBTITLE_EXTENSIONS.has(ext) ? ext : 'vtt',
        mimeType: contentType,
        qualityLabel: ext.toUpperCase() || 'SUB',
        isSubtitle: true,
        headers: reqMeta
      });
      return;
    }

    // Ignore individual media segments when configured
    if (settings.ignoreMediaSegments && SEGMENT_EXTENSIONS.has(ext)) {
      return;
    }

    const isVideoMime = VIDEO_MIME_PREFIXES.some((p) => contentType.startsWith(p));
    const isAudioMime = AUDIO_MIME_PREFIXES.some((p) => contentType.startsWith(p));
    const isMediaExt = MEDIA_EXTENSIONS.has(ext);

    if (!isVideoMime && !isAudioMime && !isMediaExt) return;
    if (contentLength > 0 && contentLength < settings.minDirectFileSizeBytes) return;

    const isAudioOnly = isAudioMime || ['m4a', 'mp3', 'aac', 'ogg', 'opus', 'wav', 'flac'].includes(ext);
    const resolvedExt = isMediaExt ? ext : (contentType.includes('webm') ? 'webm' : (isAudioOnly ? 'm4a' : 'mp4'));

    this.addStream(tabId, {
      id: `direct:${url.split('#')[0]}`,
      url,
      kind: isAudioOnly ? STREAM_KIND.AUDIO : STREAM_KIND.DIRECT,
      protocol: resolvedExt.toUpperCase(),
      ext: resolvedExt,
      mimeType: contentType,
      sizeBytes: contentLength,
      qualityLabel: isAudioOnly ? 'Audio' : resolvedExt.toUpperCase(),
      hasVideo: !isAudioOnly,
      hasAudio: true,
      isAudioOnly,
      headers: reqMeta
    });
  }

  addStream(tabId, stream) {
    const map = this.ensureTab(tabId);
    const meta = this.tabMeta.get(tabId);
    const existing = map.get(stream.id);
    const merged = {
      ...(existing || {}),
      ...stream,
      title: stream.title || existing?.title || meta.title || 'video',
      pageUrl: stream.pageUrl || existing?.pageUrl || meta.pageUrl || '',
      detectedAt: existing?.detectedAt || Date.now()
    };
    map.set(stream.id, merged);
    this.onTabUpdated?.(tabId);
  }

  async inspectManifest(tabId, url, kind, headers = {}) {
    try {
      let parsed = this.manifestCache.get(url);
      if (!parsed) {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) return;
        const text = await res.text();
        parsed = kind === STREAM_KIND.HLS
          ? parseHlsPlaylist(text, url)
          : parseDashManifest(text, url);
        this.manifestCache.set(url, parsed);
        if (this.manifestCache.size > 120) {
          this.manifestCache.delete(this.manifestCache.keys().next().value);
        }
      }

      const map = this.ensureTab(tabId);
      const id = `${kind === STREAM_KIND.HLS ? 'hls' : 'dash'}:${url}`;
      const existing = map.get(id);
      if (!existing) return;

      if (kind === STREAM_KIND.HLS) {
        if (parsed.type === 'master') {
          const top = parsed.variants[0];
          existing.variants = parsed.variants;
          existing.audioTracks = parsed.audioTracks;
          existing.subtitleTracks = parsed.subtitleTracks;
          existing.drmProtected = parsed.drmProtected;
          existing.drmSystem = parsed.drmSystem;
          if (top) {
            existing.width = top.width;
            existing.height = top.height;
            existing.fps = top.fps;
            existing.codecs = top.codecs;
            existing.bitrate = top.bandwidth;
            existing.qualityLabel = top.qualityLabel;
          }
        } else {
          existing.mediaPlaylist = parsed;
          existing.duration = parsed.totalDuration;
          existing.drmProtected = parsed.drmProtected;
          existing.drmSystem = parsed.drmSystem;
          existing.qualityLabel = `${parsed.segments.length} segs`;
        }
      } else {
        const top = parsed.videoTracks[0];
        existing.videoTracks = parsed.videoTracks;
        existing.audioTracks = parsed.audioTracks;
        existing.subtitleTracks = parsed.subtitleTracks;
        existing.duration = parsed.duration;
        existing.drmProtected = parsed.drmProtected;
        existing.drmSystem = parsed.drmSystem;
        if (top) {
          existing.width = top.width;
          existing.height = top.height;
          existing.fps = top.fps;
          existing.codecs = top.codecs;
          existing.bitrate = top.bandwidth;
          existing.qualityLabel = top.qualityLabel;
        }
      }

      map.set(id, existing);
      this.onTabUpdated?.(tabId);
    } catch {
      // Ignore transient manifest pre-fetch errors
    }
  }

  /**
   * Return sorted streams for UI, synthesizing paired Video+Audio adaptive tracks (e.g. YouTube max quality).
   */
  getTabStreams(tabId) {
    const map = this.tabStreams.get(tabId);
    const meta = this.tabMeta.get(tabId) || { title: 'video', pageUrl: '', subtitles: [] };
    if (!map) return { meta, streams: [] };

    const raw = [...map.values()];
    const adaptiveVideos = raw.filter((s) => s.isAdaptiveTrack && s.hasVideo && !s.isAudioOnly);
    const adaptiveAudios = raw.filter((s) => s.isAdaptiveTrack && s.isAudioOnly);

    const paired = [];
    if (adaptiveVideos.length > 0) {
      const sortedAudios = [...adaptiveAudios].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const bestAudioMp4 = sortedAudios.find((a) => a.ext === 'm4a' || a.mimeType?.includes('mp4'));
      const bestAudioWebm = sortedAudios.find((a) => a.ext === 'webm' || a.mimeType?.includes('webm'));
      const bestAnyAudio = sortedAudios[0] || null;

      for (const v of adaptiveVideos) {
        const audio = v.ext === 'webm'
          ? (bestAudioWebm || bestAnyAudio)
          : (bestAudioMp4 || bestAnyAudio);

        const sameFamily = audio && ((v.ext === 'webm' && audio.ext === 'webm') || (v.ext === 'mp4' && audio.ext === 'm4a'));
        const outExt = !audio
          ? (v.ext || 'mp4')
          : v.ext === 'webm' && audio.ext === 'webm'
            ? 'webm'
            : sameFamily
              ? 'mp4'
              : 'mkv';

        paired.push({
          id: audio ? `pair:${v.id}+${audio.id}` : `vidonly:${v.id}`,
          url: v.url,
          audioUrl: audio ? audio.url : null,
          kind: STREAM_KIND.ADAPTIVE_PAIR,
          protocol: v.isSabrOnly ? 'YT-SABR' : (audio ? 'YT-MUX' : 'YT-VIDEO'),
          ext: outExt,
          width: v.width,
          height: v.height,
          fps: v.fps,
          codecs: [v.codecs, audio?.codecs].filter(Boolean).join(' + '),
          bitrate: (v.bitrate || 0) + (audio?.bitrate || 0),
          sizeBytes: (v.sizeBytes || 0) + (audio?.sizeBytes || 0),
          videoSizeBytes: v.sizeBytes || 0,
          audioSizeBytes: audio?.sizeBytes || 0,
          qualityLabel: v.qualityLabel || `${v.height}p`,
          hasVideo: true,
          hasAudio: Boolean(audio),
          missingAudio: !audio,
          isAudioOnly: false,
          isSabrOnly: Boolean(v.isSabrOnly || audio?.isSabrOnly),
          audioTracks: sortedAudios,
          subtitleTracks: meta.subtitles,
          title: meta.title || v.title,
          pageUrl: meta.pageUrl || v.pageUrl,
          headers: v.headers
        });
      }
    }

    const combined = [
      ...paired,
      ...raw.filter((s) => !s.isAdaptiveTrack || s.isAudioOnly)
    ];

    combined.sort((a, b) => {
      const rank = (s) => {
        if (s.isSubtitle) return 0;
        if (s.isAudioOnly) return 1;
        return 2;
      };
      const rDiff = rank(b) - rank(a);
      if (rDiff !== 0) return rDiff;
      const hDiff = (b.height || 0) - (a.height || 0);
      if (hDiff !== 0) return hDiff;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });

    return { meta, streams: combined };
  }
}
