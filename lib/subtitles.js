/**
 * Subtitle parsing and VTT <-> SRT conversion helpers.
 */

function parseTimestampMs(raw) {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  let h = 0;
  let m = 0;
  let s = 0;
  if (parts.length === 3) {
    h = Number(parts[0]) || 0;
    m = Number(parts[1]) || 0;
    s = parseFloat(parts[2]) || 0;
  } else if (parts.length === 2) {
    m = Number(parts[0]) || 0;
    s = parseFloat(parts[1]) || 0;
  }
  return Math.round(((h * 3600) + (m * 60) + s) * 1000);
}

function formatSrtTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const rem = total % 1000;
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(rem)}`;
}

/**
 * Parse WebVTT or SRT subtitle text into normalized cues.
 * @param {string} text
 * @returns {Array<{ startMs: number, endMs: number, text: string }>}
 */
export function parseSubtitleCues(text) {
  const cues = [];
  const blocks = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE')) continue;

    let timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx === -1) continue;

    const [startRaw, endRawWithSettings] = lines[timeIdx].split('-->');
    const endRaw = endRawWithSettings.trim().split(/\s+/)[0];
    const startMs = parseTimestampMs(startRaw);
    const endMs = parseTimestampMs(endRaw);
    const cueText = lines
      .slice(timeIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '');

    if (cueText) {
      cues.push({ startMs, endMs, text: cueText });
    }
  }
  return cues;
}

/**
 * Convert WebVTT or SRT text to SRT format.
 * @param {string} text
 * @returns {string}
 */
export function toSrt(text) {
  const cues = parseSubtitleCues(text);
  return cues
    .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(c.endMs)}\n${c.text}\n`)
    .join('\n');
}
