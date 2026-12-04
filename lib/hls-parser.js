/**
 * HLS (.m3u8) Master & Media Playlist parser with DRM detection and language matching.
 */

export function resolveUrl(uri, baseUrl) {
  if (!uri) return '';
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

/**
 * Parse HLS attribute list like: TYPE=AUDIO,GROUP-ID="aac",NAME="Russian",LANGUAGE="ru"
 * @param {string} str
 * @returns {Record<string, string>}
 */
export function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    const key = match[1];
    const val = match[3] !== undefined ? match[3] : match[2];
    attrs[key] = val;
  }
  return attrs;
}

/**
 * Parse an ISO/HLS #EXT-X-KEY line and check for DRM.
 * @param {Record<string, string>} attrs
 * @param {string} baseUrl
 */
function parseKeyTag(attrs, baseUrl) {
  const method = (attrs.METHOD || 'NONE').toUpperCase();
  const keyformat = (attrs.KEYFORMAT || '').toLowerCase();
  const uri = attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null;

  const isDrm =
    method === 'SAMPLE-AES' ||
    method === 'SAMPLE-AES-CTR' ||
    method === 'SAMPLE-AES-CENC' ||
    keyformat.includes('widevine') ||
    keyformat.includes('fairplay') ||
    keyformat.includes('playready') ||
    keyformat.includes('streamingkeydelivery') ||
    (uri && uri.startsWith('skd://'));

  let drmSystem = null;
  if (isDrm) {
    if (keyformat.includes('widevine') || keyformat.includes('edef8ba9')) drmSystem = 'Widevine';
    else if (keyformat.includes('fairplay') || (uri && uri.startsWith('skd://'))) drmSystem = 'FairPlay';
    else if (keyformat.includes('playready') || keyformat.includes('9a04f079')) drmSystem = 'PlayReady';
    else drmSystem = method;
  }

  return {
    method,
    uri,
    iv: attrs.IV || null,
    keyformat: attrs.KEYFORMAT || null,
    isDrm,
    drmSystem
  };
}

/**
 * Parse an HLS playlist (master or media).
 * @param {string} content
 * @param {string} baseUrl
 */
export function parseHlsPlaylist(content, baseUrl) {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const isMaster = lines.some(
    (l) => l.startsWith('#EXT-X-STREAM-INF:') || l.startsWith('#EXT-X-MEDIA:')
  );

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl);
  }
  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioTracks = [];
  const subtitleTracks = [];
  let drmProtected = false;
  let drmSystem = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const key = parseKeyTag(parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length)), baseUrl);
      if (key.isDrm) {
        drmProtected = true;
        drmSystem = key.drmSystem;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const type = (attrs.TYPE || '').toUpperCase();
      const item = {
        type,
        groupId: attrs['GROUP-ID'] || '',
        name: attrs.NAME || attrs.LANGUAGE || 'Track',
        language: (attrs.LANGUAGE || '').toLowerCase(),
        isDefault: attrs.DEFAULT === 'YES',
        autoselect: attrs.AUTOSELECT === 'YES',
        channels: attrs.CHANNELS || null,
        url: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null
      };
      if (type === 'AUDIO' && item.url) audioTracks.push(item);
      else if (type === 'SUBTITLES' && item.url) subtitleTracks.push(item);
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let uri = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          uri = lines[j];
          i = j;
          break;
        }
      }
      if (!uri) continue;

      let width = 0;
      let height = 0;
      if (attrs.RESOLUTION) {
        const parts = attrs.RESOLUTION.split('x');
        width = Number(parts[0]) || 0;
        height = Number(parts[1]) || 0;
      }
      const bandwidth = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH']) || 0;
      const fps = attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : null;

      variants.push({
        url: resolveUrl(uri, baseUrl),
        bandwidth,
        width,
        height,
        fps,
        codecs: attrs.CODECS || '',
        audioGroup: attrs.AUDIO || null,
        subtitleGroup: attrs.SUBTITLES || null,
        qualityLabel: height ? `${height}p` : `${Math.round(bandwidth / 1000)}kbps`
      });
    }
  }

  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

  return {
    type: 'master',
    url: baseUrl,
    variants,
    audioTracks,
    subtitleTracks,
    drmProtected,
    drmSystem
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  let initSegment = null;
  let currentKey = null;
  let drmProtected = false;
  let drmSystem = null;
  let pendingDuration = 0;
  let pendingByteRange = null;
  let lastByteRangeEnd = 0;
  let mediaSequence = 0;
  let totalDuration = 0;
  let isLive = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isLive = false;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const key = parseKeyTag(parseAttributes(line.slice('#EXT-X-KEY:'.length)), baseUrl);
      if (key.isDrm) {
        drmProtected = true;
        drmSystem = key.drmSystem;
      }
      currentKey = key.method === 'NONE' ? null : key;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initSegment = {
          url: resolveUrl(attrs.URI, baseUrl),
          byteRange: parseByteRange(attrs.BYTERANGE, 0)
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const val = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = parseFloat(val) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastByteRangeEnd);
      if (pendingByteRange) {
        lastByteRangeEnd = pendingByteRange.offset + pendingByteRange.length;
      }
    } else if (!line.startsWith('#')) {
      const url = resolveUrl(line, baseUrl);
      const seq = mediaSequence + segments.length;
      const keyWithIv = currentKey
        ? {
            ...currentKey,
            ivBytes: resolveHlsIv(currentKey.iv, seq)
          }
        : null;
      segments.push({
        index: segments.length,
        sequence: seq,
        url,
        duration: pendingDuration,
        byteRange: pendingByteRange,
        key: keyWithIv
      });
      totalDuration += pendingDuration;
      pendingDuration = 0;
      pendingByteRange = null;
    }
  }

  const isFmp4 = Boolean(initSegment) || segments.some((s) => /\.(m4s|mp4|cmf)(\?|$)/i.test(s.url));

  return {
    type: 'media',
    url: baseUrl,
    initSegment,
    segments,
    totalDuration,
    isLive,
    isFmp4,
    drmProtected,
    drmSystem
  };
}

function parseByteRange(str, defaultOffset) {
  if (!str) return null;
  const [lenStr, offStr] = str.split('@');
  const length = Number(lenStr);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = offStr !== undefined ? Number(offStr) : defaultOffset;
  return { offset, length };
}

/**
 * Convert HLS hex IV or sequence number into a 16-byte Uint8Array for AES-128-CBC.
 */
export function resolveHlsIv(ivHex, sequence) {
  const iv = new Uint8Array(16);
  if (ivHex) {
    const clean = ivHex.replace(/^0x/i, '').padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) {
      iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return iv;
  }
  let seq = sequence >>> 0;
  for (let i = 15; i >= 12; i--) {
    iv[i] = seq & 0xff;
    seq >>>= 8;
  }
  return iv;
}

/**
 * Pick best matching track from audio/subtitle renditions using preferred language CSV.
 * @param {Array} tracks
 * @param {string} preferredLangCsv
 */
export function pickPreferredRendition(tracks, preferredLangCsv = 'ru,en') {
  if (!tracks || tracks.length === 0) return null;
  const langs = preferredLangCsv
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  for (const lang of langs) {
    const exact = tracks.find((t) => t.language === lang || t.language.startsWith(`${lang}-`));
    if (exact) return exact;
  }
  return tracks.find((t) => t.isDefault) || tracks[0];
}
