/**
 * DASH (.mpd) XML Manifest parser with SegmentTemplate, SegmentTimeline, SegmentList,
 * BaseURL, language track extraction, and DRM ContentProtection detection.
 */

import { DRM_SYSTEM_UUIDS } from './constants.js';
import { resolveUrl } from './hls-parser.js';

/**
 * Lightweight, dependency-free XML parser that works identically in Firefox and Node.js.
 * @param {string} xmlText
 */
export function parseXml(xmlText) {
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];

  const clean = xmlText
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const tokenRe = /<(\/?)([A-Za-z0-9_:-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(clean)) !== null) {
    if (match[5] !== undefined) {
      const txt = match[5].trim();
      if (txt) {
        stack[stack.length - 1].text += txt;
      }
      continue;
    }
    const isClose = match[1] === '/';
    const tag = match[2].includes(':') ? match[2].split(':')[1] : match[2];
    const attrStr = match[3] || '';
    const isSelfClose = match[4] === '/';

    if (isClose) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const node = { tag, attrs: parseXmlAttrs(attrStr), children: [], text: '' };
      stack[stack.length - 1].children.push(node);
      if (!isSelfClose) {
        stack.push(node);
      }
    }
  }
  return root.children[0] || null;
}

function parseXmlAttrs(str) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function decodeXmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function findChildren(node, tag) {
  return (node?.children || []).filter((c) => c.tag === tag);
}

function findFirst(node, tag) {
  return (node?.children || []).find((c) => c.tag === tag) || null;
}

/**
 * Parse ISO 8601 duration (e.g. PT1H2M34.5S) to seconds.
 */
export function parseIsoDuration(str) {
  if (!str) return 0;
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/i.exec(str.trim());
  if (!m) return 0;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  return days * 86400 + hours * 3600 + mins * 60 + secs;
}

function expandDashTemplate(template, { id, number, bandwidth, time }) {
  return template
    .replace(/\$RepresentationID\$/g, String(id ?? ''))
    .replace(/\$Bandwidth(?:%0(\d+)d)?\$/g, (_, width) =>
      width ? String(bandwidth ?? 0).padStart(Number(width), '0') : String(bandwidth ?? 0)
    )
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, width) =>
      width ? String(number ?? 0).padStart(Number(width), '0') : String(number ?? 0)
    )
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, width) =>
      width ? String(time ?? 0).padStart(Number(width), '0') : String(time ?? 0)
    )
    .replace(/\$\$/g, '$');
}

function checkContentProtection(nodes) {
  for (const cp of nodes) {
    const scheme = (cp.attrs.schemeIdUri || '').toLowerCase();
    for (const [uuid, name] of Object.entries(DRM_SYSTEM_UUIDS)) {
      if (scheme.includes(uuid)) {
        return { drmProtected: true, drmSystem: name };
      }
    }
    if (scheme.includes('mp4protection') && (cp.attrs.value || '').toLowerCase() === 'cenc') {
      // CENC alone indicates encryption; check if another DRM scheme is present or mark encrypted
      return { drmProtected: true, drmSystem: 'CENC' };
    }
  }
  return { drmProtected: false, drmSystem: null };
}

function buildBaseUrl(parentBase, node) {
  const baseEl = findFirst(node, 'BaseURL');
  if (baseEl && baseEl.text) {
    return resolveUrl(baseEl.text, parentBase);
  }
  return parentBase;
}

/**
 * Parse a DASH .mpd XML string into structured video, audio, and subtitle representations.
 * @param {string} xmlText
 * @param {string} manifestUrl
 */
export function parseDashManifest(xmlText, manifestUrl) {
  const mpd = parseXml(xmlText);
  if (!mpd || mpd.tag !== 'MPD') {
    throw new Error('Invalid DASH MPD manifest');
  }

  const mpdDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = buildBaseUrl(manifestUrl, mpd);

  const videoTracks = [];
  const audioTracks = [];
  const subtitleTracks = [];
  let drmProtected = false;
  let drmSystem = null;

  const periods = findChildren(mpd, 'Period');
  for (const period of periods) {
    const periodDuration = parseIsoDuration(period.attrs.duration) || mpdDuration;
    const periodBase = buildBaseUrl(mpdBase, period);

    for (const aset of findChildren(period, 'AdaptationSet')) {
      const asetBase = buildBaseUrl(periodBase, aset);
      const asetCp = checkContentProtection(findChildren(aset, 'ContentProtection'));
      if (asetCp.drmProtected) {
        drmProtected = true;
        drmSystem = drmSystem || asetCp.drmSystem;
      }

      const asetMime = (aset.attrs.mimeType || '').toLowerCase();
      const asetContentType = (aset.attrs.contentType || '').toLowerCase();
      const lang = (aset.attrs.lang || '').toLowerCase();
      const asetSegTpl = findFirst(aset, 'SegmentTemplate');
      const asetSegList = findFirst(aset, 'SegmentList');

      for (const rep of findChildren(aset, 'Representation')) {
        const repCp = checkContentProtection(findChildren(rep, 'ContentProtection'));
        const repDrm = asetCp.drmProtected || repCp.drmProtected;
        if (repCp.drmProtected) {
          drmProtected = true;
          drmSystem = drmSystem || repCp.drmSystem;
        }

        const repBase = buildBaseUrl(asetBase, rep);
        const id = rep.attrs.id || '';
        const mimeType = (rep.attrs.mimeType || asetMime).toLowerCase();
        const codecs = rep.attrs.codecs || aset.attrs.codecs || '';
        const width = Number(rep.attrs.width || aset.attrs.width || 0);
        const height = Number(rep.attrs.height || aset.attrs.height || 0);
        const bandwidth = Number(rep.attrs.bandwidth || 0);
        const fpsRaw = rep.attrs.frameRate || aset.attrs.frameRate || '';
        const fps = parseFrameRate(fpsRaw);

        const segTpl = findFirst(rep, 'SegmentTemplate') || asetSegTpl;
        const segList = findFirst(rep, 'SegmentList') || asetSegList;

        const { initUrl, segments } = resolveDashSegments({
          repBase,
          id,
          bandwidth,
          periodDuration,
          segTpl,
          segList,
          hasDirectBaseUrl: Boolean(findFirst(rep, 'BaseURL'))
        });

        const kind = classifyDashTrack(mimeType, asetContentType, codecs);
        const track = {
          id,
          kind,
          mimeType,
          codecs,
          width,
          height,
          fps,
          bandwidth,
          lang,
          qualityLabel: height ? `${height}p` : (bandwidth ? `${Math.round(bandwidth / 1000)}kbps` : 'auto'),
          initUrl,
          segments,
          drmProtected: repDrm,
          drmSystem: repCp.drmSystem || asetCp.drmSystem
        };

        if (kind === 'video') videoTracks.push(track);
        else if (kind === 'audio') audioTracks.push(track);
        else if (kind === 'subtitle') subtitleTracks.push(track);
      }
    }
  }

  videoTracks.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);

  return {
    url: manifestUrl,
    duration: mpdDuration,
    videoTracks,
    audioTracks,
    subtitleTracks,
    drmProtected,
    drmSystem
  };
}

function parseFrameRate(raw) {
  if (!raw) return null;
  if (raw.includes('/')) {
    const [num, den] = raw.split('/').map(Number);
    return den ? Math.round((num / den) * 100) / 100 : null;
  }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function classifyDashTrack(mimeType, contentType, codecs) {
  if (contentType === 'video' || mimeType.startsWith('video/')) return 'video';
  if (contentType === 'audio' || mimeType.startsWith('audio/')) return 'audio';
  if (contentType === 'text' || mimeType.includes('vtt') || mimeType.includes('ttml')) return 'subtitle';
  if (/avc|hev|hvc|vp8|vp9|av01/i.test(codecs)) return 'video';
  if (/mp4a|opus|vorbis|ac-3|ec-3/i.test(codecs)) return 'audio';
  return 'video';
}

function resolveDashSegments({ repBase, id, bandwidth, periodDuration, segTpl, segList, hasDirectBaseUrl }) {
  let initUrl = null;
  const segments = [];

  if (segTpl) {
    const timescale = Number(segTpl.attrs.timescale || 1);
    const startNumber = Number(segTpl.attrs.startNumber ?? 1);
    const mediaTpl = segTpl.attrs.media || '';
    const initTpl = segTpl.attrs.initialization || '';

    if (initTpl) {
      initUrl = resolveUrl(
        expandDashTemplate(initTpl, { id, number: startNumber, bandwidth, time: 0 }),
        repBase
      );
    }

    const timeline = findFirst(segTpl, 'SegmentTimeline');
    if (timeline) {
      let currentTime = 0;
      let segNum = startNumber;
      for (const s of findChildren(timeline, 'S')) {
        if (s.attrs.t !== undefined) currentTime = Number(s.attrs.t);
        const d = Number(s.attrs.d || 0);
        const r = Number(s.attrs.r || 0);
        for (let k = 0; k <= r; k++) {
          const url = resolveUrl(
            expandDashTemplate(mediaTpl, { id, number: segNum, bandwidth, time: currentTime }),
            repBase
          );
          segments.push({ index: segments.length, url, time: currentTime, duration: d / timescale });
          currentTime += d;
          segNum += 1;
        }
      }
    } else if (segTpl.attrs.duration && periodDuration > 0) {
      const segDurationSec = Number(segTpl.attrs.duration) / timescale;
      const count = Math.max(1, Math.ceil(periodDuration / segDurationSec));
      for (let i = 0; i < count; i++) {
        const num = startNumber + i;
        const url = resolveUrl(
          expandDashTemplate(mediaTpl, { id, number: num, bandwidth, time: i * Number(segTpl.attrs.duration) }),
          repBase
        );
        segments.push({ index: i, url, duration: segDurationSec });
      }
    }
  } else if (segList) {
    const initEl = findFirst(segList, 'Initialization');
    if (initEl?.attrs.sourceURL) {
      initUrl = resolveUrl(initEl.attrs.sourceURL, repBase);
    }
    for (const segEl of findChildren(segList, 'SegmentURL')) {
      if (segEl.attrs.media) {
        segments.push({
          index: segments.length,
          url: resolveUrl(segEl.attrs.media, repBase),
          duration: 0
        });
      }
    }
  } else if (hasDirectBaseUrl || repBase) {
    segments.push({ index: 0, url: repBase, duration: periodDuration });
  }

  return { initUrl, segments };
}
