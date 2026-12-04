/**
 * SmartNaming template engine and cross-platform download path sanitizer.
 */

const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Sanitize a single filename or folder segment.
 * @param {string} raw
 * @param {string} fallback
 * @returns {string}
 */
export function sanitizeSegment(raw, fallback = 'video') {
  if (!raw || typeof raw !== 'string') return fallback;
  let cleaned = raw
    .replace(INVALID_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length > 160) {
    cleaned = cleaned.slice(0, 160).trim();
  }
  return cleaned || fallback;
}

/**
 * Format a Date object into { date: 'YYYY-MM-DD', time: 'HH-MM-SS' }.
 * @param {Date} now
 */
export function formatTimestampParts(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return { date, time };
}

/**
 * Extract clean domain from URL.
 * @param {string} urlStr
 * @returns {string}
 */
export function extractDomain(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname.replace(/^www\./i, '') || 'site';
  } catch {
    return 'site';
  }
}

/**
 * Build template variables from stream metadata and page info.
 * @param {object} meta
 * @returns {Record<string, string>}
 */
export function buildNamingContext(meta = {}) {
  const { date, time } = formatTimestampParts(meta.now instanceof Date ? meta.now : new Date());
  const height = meta.height ? Number(meta.height) : 0;
  const width = meta.width ? Number(meta.width) : 0;
  const quality = meta.qualityLabel || (height ? `${height}p` : (meta.isAudioOnly ? 'audio' : 'best'));
  const domain = extractDomain(meta.pageUrl || meta.url || '');

  return {
    title: sanitizeSegment(meta.title || 'video', 'video'),
    quality: sanitizeSegment(quality, 'best'),
    height: height ? String(height) : '',
    width: width ? String(width) : '',
    fps: meta.fps ? `${Math.round(meta.fps)}fps` : '',
    codec: sanitizeSegment(meta.codec || '', ''),
    domain: sanitizeSegment(domain, 'site'),
    host: sanitizeSegment(domain, 'site'),
    date,
    time,
    lang: sanitizeSegment(meta.lang || '', ''),
    protocol: sanitizeSegment(meta.protocol || '', ''),
    ext: sanitizeSegment((meta.ext || 'mp4').replace(/^\./, ''), 'mp4')
  };
}

/**
 * Render a SmartNaming template string (without extension).
 * Collapses empty brackets like `[]` or `()` when optional tokens are empty.
 * @param {string} template
 * @param {object} meta
 * @returns {string}
 */
export function renderSmartName(template, meta = {}) {
  const ctx = buildNamingContext(meta);
  const rawTemplate = (template && template.trim()) || '{title} [{quality}]';

  let rendered = rawTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ctx, k) ? ctx[k] : '';
  });

  // Clean up empty delimiters left by missing optional tokens like {fps} or {lang}
  rendered = rendered
    .replace(/\[\s*\]/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[-_\s]+$/g, '')
    .trim();

  return sanitizeSegment(rendered, ctx.title || 'video');
}

/**
 * Render and sanitize a relative subfolder path inside Firefox Downloads.
 * @param {string} subfolderTemplate
 * @param {object} meta
 * @returns {string}
 */
export function renderSubfolderPath(subfolderTemplate, meta = {}) {
  if (!subfolderTemplate || typeof subfolderTemplate !== 'string') return '';
  const ctx = buildNamingContext(meta);

  const replaced = subfolderTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ctx, k) ? ctx[k] : '';
  });

  const segments = replaced
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeSegment(seg, ''))
    .filter(Boolean);

  return segments.join('/');
}

/**
 * Build final relative path for `browser.downloads.download({ filename })`.
 * @param {object} params
 * @returns {string}
 */
export function buildDownloadFilename({
  customName,
  template,
  subfolderTemplate,
  ext,
  meta
}) {
  const cleanExt = sanitizeSegment((ext || 'mp4').replace(/^\./, '').toLowerCase(), 'mp4');
  const baseName = customName && customName.trim()
    ? sanitizeSegment(customName.replace(/\.[a-z0-9]{2,5}$/i, ''), 'video')
    : renderSmartName(template, { ...meta, ext: cleanExt });

  const folder = renderSubfolderPath(subfolderTemplate, { ...meta, ext: cleanExt });
  return folder ? `${folder}/${baseName}.${cleanExt}` : `${baseName}.${cleanExt}`;
}
