/**
 * Content script: extracts page title, HTML5 <video>/<audio>/<track> elements,
 * and non-encrypted player metadata (e.g. YouTube ytInitialPlayerResponse) when present.
 */

(() => {
  let lastReportedKey = '';

  function getCleanTitle() {
    if (location.hostname.includes('youtube.com')) {
      const h1 =
        document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
        document.querySelector('h1.title yt-formatted-string') ||
        document.querySelector('#title h1');
      if (h1 && h1.textContent?.trim()) {
        return h1.textContent.trim();
      }
      return document.title.replace(/\s*-\s*YouTube$/i, '').trim() || 'YouTube Video';
    }
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
    return (ogTitle || document.title || 'video').trim();
  }

  function extractHtmlMedia() {
    const media = [];
    const subtitles = [];
    const seen = new Set();

    document.querySelectorAll('video, audio').forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const srcs = [el.currentSrc, el.src];
      el.querySelectorAll('source').forEach((s) => srcs.push(s.src));

      for (const raw of srcs) {
        if (!raw || raw.startsWith('blob:') || raw.startsWith('data:') || seen.has(raw)) continue;
        seen.add(raw);
        media.push({
          url: raw,
          isAudioOnly: tag === 'audio',
          width: el.videoWidth || 0,
          height: el.videoHeight || 0,
          duration: Number.isFinite(el.duration) ? el.duration : 0
        });
      }

      el.querySelectorAll('track').forEach((t) => {
        if (!t.src || seen.has(t.src)) return;
        seen.add(t.src);
        subtitles.push({
          url: t.src,
          lang: (t.srclang || 'und').toLowerCase(),
          label: t.label || t.srclang || 'Subtitles'
        });
      });
    });

    return { media, subtitles };
  }

  function extractYouTubeData() {
    if (!location.hostname.includes('youtube.com')) return null;
    try {
      const uw = window.wrappedJSObject || window;
      const moviePlayer = document.querySelector('#movie_player')?.wrappedJSObject;
      const livePr = typeof moviePlayer?.getPlayerResponse === 'function' ? moviePlayer.getPlayerResponse() : null;
      const pr = livePr || uw.ytInitialPlayerResponse;
      if (!pr || typeof pr !== 'object') return null;

      const videoDetails = pr.videoDetails || {};
      const streamingData = pr.streamingData || {};
      const formats = [];

      const collect = (arr, isAdaptive) => {
        if (!Array.isArray(arr)) return;
        for (const f of arr) {
          if (!f || !f.url) continue; // Only collect formats with direct URLs
          const mime = String(f.mimeType || '');
          const isVideo = mime.startsWith('video/');
          const isAudio = mime.startsWith('audio/');
          formats.push({
            itag: Number(f.itag) || 0,
            url: String(f.url),
            mimeType: mime.split(';')[0].trim(),
            codecs: (mime.match(/codecs="([^"]+)"/) || [])[1] || '',
            width: Number(f.width) || 0,
            height: Number(f.height) || 0,
            fps: Number(f.fps) || 0,
            bitrate: Number(f.bitrate) || 0,
            contentLength: Number(f.contentLength) || 0,
            qualityLabel: f.qualityLabel || (f.height ? `${f.height}p` : ''),
            isVideo,
            isAudio,
            isAdaptive
          });
        }
      };

      collect(streamingData.formats, false);
      collect(streamingData.adaptiveFormats, true);

      const captions = [];
      const captionTracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(captionTracks)) {
        for (const ct of captionTracks) {
          if (!ct.baseUrl) continue;
          captions.push({
            url: `${ct.baseUrl}&fmt=vtt`,
            lang: (ct.languageCode || 'und').toLowerCase(),
            label: ct.name?.simpleText || ct.languageCode || 'CC'
          });
        }
      }

      const thumbs = videoDetails.thumbnail?.thumbnails;
      const thumbUrl = Array.isArray(thumbs) && thumbs.length > 0
        ? thumbs[thumbs.length - 1].url
        : (videoDetails.videoId ? `https://i.ytimg.com/vi/${videoDetails.videoId}/hqdefault.jpg` : '');

      const avatarImg =
        document.querySelector('ytd-video-owner-renderer #avatar img#img') ||
        document.querySelector('#owner #avatar img') ||
        document.querySelector('ytd-channel-name img');

      return {
        videoId: videoDetails.videoId || '',
        title: videoDetails.title || getCleanTitle(),
        author: videoDetails.author || document.querySelector('#owner #channel-name a')?.textContent?.trim() || '',
        channelAvatar: avatarImg?.src || '',
        thumbnail: thumbUrl,
        duration: Number(videoDetails.lengthSeconds) || 0,
        formats,
        captions
      };
    } catch {
      return null;
    }
  }

  function extractPageBranding() {
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
    const videoPoster = document.querySelector('video[poster]')?.getAttribute('poster') || '';
    const siteName = document.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || location.hostname.replace(/^www\./, '');
    const iconLink = document.querySelector('link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]')?.href || '';
    return {
      thumbnail: ogImage || videoPoster || '',
      channelName: siteName,
      channelAvatar: iconLink
    };
  }

  function extractPerfMediaUrls() {
    const urls = [];
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const e of entries) {
        if (e.name && e.name.includes('googlevideo.com/videoplayback')) {
          urls.push(e.name);
        }
      }
    } catch {
      // Ignore performance API errors
    }
    return urls;
  }

  function scanAndReport(force = false) {
    const title = getCleanTitle();
    const { media, subtitles } = extractHtmlMedia();
    const yt = extractYouTubeData();
    const branding = extractPageBranding();
    const perfUrls = extractPerfMediaUrls();

    const thumbnail = yt?.thumbnail || branding.thumbnail;
    const channelName = yt?.author || branding.channelName;
    const channelAvatar = yt?.channelAvatar || branding.channelAvatar;
    const duration = yt?.duration || media.find((m) => m.duration > 0)?.duration || 0;

    const key = `${location.href}|${title}|${media.length}|${yt?.videoId || ''}|${yt?.formats?.length || 0}|${perfUrls.length}|${channelAvatar}|${thumbnail}`;
    if (!force && key === lastReportedKey) return;
    lastReportedKey = key;

    browser.runtime.sendMessage({
      type: 'CONTENT_METADATA',
      payload: {
        pageUrl: location.href,
        title: yt?.title || title,
        videoId: yt?.videoId || '',
        thumbnail,
        channelName,
        channelAvatar,
        duration,
        media,
        subtitles: [...subtitles, ...(yt?.captions || [])],
        ytFormats: yt?.formats || [],
        perfUrls
      }
    }).catch(() => {});
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'REQUEST_RESCAN') {
      scanAndReport(true);
      return Promise.resolve({ ok: true });
    }
    return undefined;
  });

  window.addEventListener('yt-navigate-finish', () => {
    setTimeout(() => scanAndReport(true), 600);
  });

  window.addEventListener('popstate', () => {
    setTimeout(() => scanAndReport(true), 400);
  });

  setTimeout(() => scanAndReport(true), 500);
  setInterval(() => scanAndReport(false), 3500);
})();
