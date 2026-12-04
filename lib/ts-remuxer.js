/**
 * Pure-JS MPEG-TS (.ts) demuxer & H.264/AAC -> fMP4 / M4A remuxer.
 * Converts HLS MPEG-TS segments directly into standard playable .mp4 or .m4a in-browser.
 */

import {
  buildFragmentFromSamples,
  concatBytes,
  makeBox,
  makeDefaultFtyp,
  makeFullBox,
  writeU32
} from './mp4-muxer.js';

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350
];

function writeU16(buf, off, val) {
  buf[off] = (val >>> 8) & 0xff;
  buf[off + 1] = val & 0xff;
}

function parsePtsDts(pes, off) {
  const flags = pes[off + 7];
  const hasPts = (flags & 0x80) !== 0;
  const hasDts = (flags & 0x40) !== 0;
  const headerLen = pes[off + 8];
  const payloadStart = off + 9 + headerLen;

  const readTs = (p) => {
    const b0 = pes[p];
    const b1 = pes[p + 1];
    const b2 = pes[p + 2];
    const b3 = pes[p + 3];
    const b4 = pes[p + 4];
    const hi = ((b0 >> 1) & 0x07);
    const mid = ((b1 << 7) | (b2 >> 1)) & 0x7fff;
    const lo = ((b3 << 7) | (b4 >> 1)) & 0x7fff;
    return hi * 0x40000000 + mid * 0x8000 + lo;
  };

  const pts = hasPts && off + 14 <= pes.byteLength ? readTs(off + 9) : 0;
  const dts = hasDts && off + 19 <= pes.byteLength ? readTs(off + 14) : pts;
  return { pts, dts, payloadStart };
}

/**
 * Demux MPEG-TS packets into raw PES buffers grouped by elementary stream type.
 */
export function demuxMpegTs(tsBytes) {
  let start = 0;
  while (start < tsBytes.byteLength && tsBytes[start] !== 0x47) start++;

  let pmtPid = -1;
  let videoPid = -1;
  let videoType = 0;
  let audioPid = -1;
  let audioType = 0;

  const pesBuffers = new Map(); // pid -> Uint8Array[]
  const videoFrames = [];
  const audioFrames = [];

  const flushPes = (pid) => {
    const chunks = pesBuffers.get(pid);
    if (!chunks || chunks.length === 0) return;
    pesBuffers.set(pid, []);
    const pes = concatBytes(chunks);
    if (pes.byteLength < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;
    const { pts, dts, payloadStart } = parsePtsDts(pes, 0);
    if (payloadStart >= pes.byteLength) return;
    const payload = pes.subarray(payloadStart);
    if (pid === videoPid) {
      videoFrames.push({ pts, dts, payload });
    } else if (pid === audioPid) {
      audioFrames.push({ pts, dts, payload });
    }
  };

  for (let pos = start; pos + 188 <= tsBytes.byteLength; pos += 188) {
    if (tsBytes[pos] !== 0x47) {
      // Re-sync if needed
      let nextSync = pos + 1;
      while (nextSync < tsBytes.byteLength && tsBytes[nextSync] !== 0x47) nextSync++;
      pos = nextSync - 188;
      continue;
    }

    const pusi = (tsBytes[pos + 1] & 0x40) !== 0;
    const pid = ((tsBytes[pos + 1] & 0x1f) << 8) | tsBytes[pos + 2];
    const afc = (tsBytes[pos + 3] >> 4) & 0x03;
    let payloadOff = pos + 4;
    if (afc === 0 || afc === 2) continue;
    if (afc === 3) {
      const afLen = tsBytes[payloadOff];
      payloadOff += 1 + afLen;
    }
    if (payloadOff >= pos + 188) continue;
    const pktPayload = tsBytes.subarray(payloadOff, pos + 188);

    if (pid === 0) {
      const pointer = pusi ? pktPayload[0] + 1 : 0;
      const sec = pktPayload.subarray(pointer);
      if (sec.byteLength >= 12 && sec[0] === 0x00) {
        const secLen = ((sec[1] & 0x0f) << 8) | sec[2];
        for (let i = 8; i + 4 <= Math.min(sec.byteLength, secLen + 3 - 4); i += 4) {
          const progNum = (sec[i] << 8) | sec[i + 1];
          const progPid = ((sec[i + 2] & 0x1f) << 8) | sec[i + 3];
          if (progNum !== 0) {
            pmtPid = progPid;
            break;
          }
        }
      }
      continue;
    }

    if (pid === pmtPid) {
      const pointer = pusi ? pktPayload[0] + 1 : 0;
      const sec = pktPayload.subarray(pointer);
      if (sec.byteLength >= 12 && sec[0] === 0x02) {
        const secLen = ((sec[1] & 0x0f) << 8) | sec[2];
        const progInfoLen = ((sec[10] & 0x0f) << 8) | sec[11];
        let i = 12 + progInfoLen;
        const end = Math.min(sec.byteLength, 3 + secLen - 4);
        while (i + 5 <= end) {
          const streamType = sec[i];
          const elemPid = ((sec[i + 1] & 0x1f) << 8) | sec[i + 2];
          const esInfoLen = ((sec[i + 3] & 0x0f) << 8) | sec[i + 4];
          if (streamType === 0x1b && videoPid === -1) {
            videoPid = elemPid;
            videoType = streamType;
          } else if ((streamType === 0x0f || streamType === 0x03 || streamType === 0x04) && audioPid === -1) {
            audioPid = elemPid;
            audioType = streamType;
          }
          i += 5 + esInfoLen;
        }
      }
      continue;
    }

    if (pid === videoPid || pid === audioPid) {
      if (pusi) flushPes(pid);
      if (!pesBuffers.has(pid)) pesBuffers.set(pid, []);
      pesBuffers.get(pid).push(pktPayload);
    }
  }

  if (videoPid !== -1) flushPes(videoPid);
  if (audioPid !== -1) flushPes(audioPid);

  return { videoType, audioType, videoFrames, audioFrames };
}

/**
 * Split Annex-B byte stream into individual NAL units (without start codes).
 */
function splitAnnexBNalus(bytes) {
  const nalus = [];
  let i = 0;
  let naluStart = -1;

  while (i < bytes.byteLength) {
    if (
      i + 2 < bytes.byteLength &&
      bytes[i] === 0x00 &&
      bytes[i + 1] === 0x00 &&
      (bytes[i + 2] === 0x01 || (i + 3 < bytes.byteLength && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01))
    ) {
      const scLen = bytes[i + 2] === 0x01 ? 3 : 4;
      if (naluStart !== -1 && i > naluStart) {
        nalus.push(bytes.subarray(naluStart, i));
      }
      i += scLen;
      naluStart = i;
    } else {
      i++;
    }
  }
  if (naluStart !== -1 && naluStart < bytes.byteLength) {
    nalus.push(bytes.subarray(naluStart));
  }
  return nalus;
}

/**
 * Parse H.264 SPS (RBSP) dimensions using Exp-Golomb decoding.
 */
function parseSpsDimensions(sps) {
  // Remove emulation prevention bytes 0x03 after 0x00 0x00
  const rbsp = [];
  for (let i = 1; i < sps.byteLength; i++) {
    if (i >= 2 && sps[i] === 0x03 && sps[i - 1] === 0x00 && sps[i - 2] === 0x00) continue;
    rbsp.push(sps[i]);
  }
  let bitPos = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = bitPos >> 3;
      const bitIdx = 7 - (bitPos & 7);
      const b = byteIdx < rbsp.length ? (rbsp[byteIdx] >> bitIdx) & 1 : 0;
      v = (v << 1) | b;
      bitPos++;
    }
    return v;
  };
  const readUE = () => {
    let zeros = 0;
    while (readBits(1) === 0 && zeros < 32) zeros++;
    return ((1 << zeros) - 1) + readBits(zeros);
  };
  const readSE = () => {
    const v = readUE();
    return (v & 1) ? ((v + 1) >> 1) : -(v >> 1);
  };

  try {
    const profileIdc = readBits(8);
    readBits(16); // constraint_set_flags + level_idc
    readUE(); // seq_parameter_set_id
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134].includes(profileIdc)) {
      const chromaFormatIdc = readUE();
      if (chromaFormatIdc === 3) readBits(1);
      readUE();
      readUE();
      readBits(1);
      if (readBits(1)) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (readBits(1)) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) nextScale = (lastScale + readSE() + 256) % 256;
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }
    readUE(); // log2_max_frame_num_minus4
    const pocType = readUE();
    if (pocType === 0) readUE();
    else if (pocType === 1) {
      readBits(1);
      readSE();
      readSE();
      const n = readUE();
      for (let i = 0; i < n; i++) readSE();
    }
    readUE(); // max_num_ref_frames
    readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = readUE();
    const picHeightInMapUnitsMinus1 = readUE();
    const frameMbsOnlyFlag = readBits(1);
    if (!frameMbsOnlyFlag) readBits(1);
    readBits(1); // direct_8x8_inference_flag
    let cropL = 0; let cropR = 0; let cropT = 0; let cropB = 0;
    if (readBits(1)) {
      cropL = readUE(); cropR = readUE(); cropT = readUE(); cropB = readUE();
    }
    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropL + cropR) * 2;
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropT + cropB) * 2;
    if (width > 0 && height > 0) return { width, height };
  } catch {
    // Fallback below
  }
  return { width: 1280, height: 720 };
}

function extractAacFrames(pesFrames) {
  const merged = concatBytes(pesFrames.map((f) => f.payload));
  const samples = [];
  let config = null;
  let pos = 0;
  let frameIndex = 0;

  while (pos + 7 <= merged.byteLength) {
    if (merged[pos] !== 0xff || (merged[pos + 1] & 0xf0) !== 0xf0) {
      pos++;
      continue;
    }
    const protectionAbsent = merged[pos + 1] & 0x01;
    const profile = (merged[pos + 2] >> 6) & 0x03;
    const srIdx = (merged[pos + 2] >> 2) & 0x0f;
    const chanCfg = ((merged[pos + 2] & 0x01) << 2) | ((merged[pos + 3] >> 6) & 0x03);
    const frameLen =
      ((merged[pos + 3] & 0x03) << 11) |
      (merged[pos + 4] << 3) |
      ((merged[pos + 5] >> 5) & 0x07);

    const headerLen = protectionAbsent ? 7 : 9;
    if (frameLen < headerLen || pos + frameLen > merged.byteLength) break;

    if (!config) {
      const sampleRate = AAC_SAMPLE_RATES[srIdx] || 48000;
      const effChan = chanCfg || 2;
      const ascVal = ((profile + 1) << 11) | (srIdx << 7) | (effChan << 3);
      config = {
        sampleRate,
        channels: effChan,
        asc: new Uint8Array([(ascVal >> 8) & 0xff, ascVal & 0xff])
      };
    }

    const raw = merged.subarray(pos + headerLen, pos + frameLen);
    samples.push({
      data: raw,
      size: raw.byteLength,
      duration: 1024,
      decodeTime: frameIndex * 1024,
      isSync: true
    });
    frameIndex++;
    pos += frameLen;
  }

  return { config, samples };
}

function buildVideoTrak(trackId, sps, pps, width, height, durationTicks) {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 8, trackId);
  writeU32(tkhd, 20, durationTicks);
  writeU32(tkhd, 76, width << 16);
  writeU32(tkhd, 80, height << 16);
  const tkhdBox = makeFullBox('tkhd', 0, 7, tkhd);

  const mdhd = new Uint8Array(20);
  writeU32(mdhd, 8, 90000);
  writeU32(mdhd, 12, durationTicks);
  writeU16(mdhd, 16, 0x55c4);
  const mdhdBox = makeFullBox('mdhd', 0, 0, mdhd);

  const hdlr = new Uint8Array(25);
  hdlr.set(new TextEncoder().encode('vide'), 4);
  hdlr.set(new TextEncoder().encode('VideoHandler'), 12);
  const hdlrBox = makeFullBox('hdlr', 0, 0, hdlr);

  const avcC = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  avcC[0] = 1;
  avcC[1] = sps[1] || 0x64;
  avcC[2] = sps[2] || 0x00;
  avcC[3] = sps[3] || 0x28;
  avcC[4] = 0xff;
  avcC[5] = 0xe1;
  writeU16(avcC, 6, sps.byteLength);
  avcC.set(sps, 8);
  let p = 8 + sps.byteLength;
  avcC[p++] = 1;
  writeU16(avcC, p, pps.byteLength);
  p += 2;
  avcC.set(pps, p);
  const avcCBox = makeBox('avcC', avcC);

  const avc1 = new Uint8Array(78);
  writeU16(avc1, 6, 1); // data_reference_index
  writeU16(avc1, 24, width);
  writeU16(avc1, 26, height);
  writeU32(avc1, 28, 0x00480000);
  writeU32(avc1, 32, 0x00480000);
  writeU16(avc1, 40, 1);
  writeU16(avc1, 74, 24);
  writeU16(avc1, 76, 0xffff);
  const avc1Box = makeBox('avc1', avc1, avcCBox);

  const stsdCount = new Uint8Array(4);
  writeU32(stsdCount, 0, 1);
  const stsd = makeFullBox('stsd', 0, 0, stsdCount, avc1Box);
  const zero4 = new Uint8Array(4);
  const zero8 = new Uint8Array(8);
  const stbl = makeBox(
    'stbl',
    stsd,
    makeFullBox('stts', 0, 0, zero4),
    makeFullBox('stsc', 0, 0, zero4),
    makeFullBox('stsz', 0, 0, zero8),
    makeFullBox('stco', 0, 0, zero4)
  );
  const urlBox = makeFullBox('url ', 0, 1);
  const drefCount = new Uint8Array(4);
  writeU32(drefCount, 0, 1);
  const dinf = makeBox('dinf', makeFullBox('dref', 0, 0, drefCount, urlBox));
  const minf = makeBox('minf', makeFullBox('vmhd', 0, 1, new Uint8Array(8)), dinf, stbl);
  return makeBox('trak', tkhdBox, makeBox('mdia', mdhdBox, hdlrBox, minf));
}

function buildAudioTrak(trackId, config, durationTicks) {
  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 8, trackId);
  writeU32(tkhd, 20, Math.round((durationTicks * 90000) / config.sampleRate));
  writeU16(tkhd, 36, 0x0100); // volume 1.0
  const tkhdBox = makeFullBox('tkhd', 0, 7, tkhd);

  const mdhd = new Uint8Array(20);
  writeU32(mdhd, 8, config.sampleRate);
  writeU32(mdhd, 12, durationTicks);
  writeU16(mdhd, 16, 0x55c4);
  const mdhdBox = makeFullBox('mdhd', 0, 0, mdhd);

  const hdlr = new Uint8Array(25);
  hdlr.set(new TextEncoder().encode('soun'), 4);
  hdlr.set(new TextEncoder().encode('SoundHandler'), 12);
  const hdlrBox = makeFullBox('hdlr', 0, 0, hdlr);

  const esdsPayload = new Uint8Array([
    0x03, 0x19, 0x00, 0x01, 0x00,
    0x04, 0x11, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x01, 0xf4, 0x00, 0x00, 0x01, 0xf4, 0x00,
    0x05, 0x02, config.asc[0], config.asc[1],
    0x06, 0x01, 0x02
  ]);
  const esdsBox = makeFullBox('esds', 0, 0, esdsPayload);

  const mp4a = new Uint8Array(28);
  writeU16(mp4a, 6, 1);
  writeU16(mp4a, 16, config.channels);
  writeU16(mp4a, 18, 16);
  writeU32(mp4a, 24, config.sampleRate << 16);
  const mp4aBox = makeBox('mp4a', mp4a, esdsBox);

  const stsdCount = new Uint8Array(4);
  writeU32(stsdCount, 0, 1);
  const stsd = makeFullBox('stsd', 0, 0, stsdCount, mp4aBox);
  const zero4 = new Uint8Array(4);
  const zero8 = new Uint8Array(8);
  const stbl = makeBox(
    'stbl',
    stsd,
    makeFullBox('stts', 0, 0, zero4),
    makeFullBox('stsc', 0, 0, zero4),
    makeFullBox('stsz', 0, 0, zero8),
    makeFullBox('stco', 0, 0, zero4)
  );
  const urlBox = makeFullBox('url ', 0, 1);
  const drefCount = new Uint8Array(4);
  writeU32(drefCount, 0, 1);
  const dinf = makeBox('dinf', makeFullBox('dref', 0, 0, drefCount, urlBox));
  const minf = makeBox('minf', makeFullBox('smhd', 0, 0, new Uint8Array(4)), dinf, stbl);
  return makeBox('trak', tkhdBox, makeBox('mdia', mdhdBox, hdlrBox, minf));
}

function makeTrex(trackId) {
  const p = new Uint8Array(20);
  writeU32(p, 0, trackId);
  writeU32(p, 4, 1);
  return makeFullBox('trex', 0, 0, p);
}

function makeMvhd(timescale, duration, nextTrackId) {
  const p = new Uint8Array(96);
  writeU32(p, 8, timescale);
  writeU32(p, 12, duration);
  writeU32(p, 16, 0x00010000); // rate 1.0
  writeU16(p, 20, 0x0100); // volume 1.0
  writeU32(p, 32, 0x00010000);
  writeU32(p, 48, 0x00010000);
  writeU32(p, 64, 0x40000000);
  writeU32(p, 92, nextTrackId);
  return makeFullBox('mvhd', 0, 0, p);
}

function chunkSamples(samples, trackId, timescale, startSeq = 1) {
  const frags = [];
  const targetDur = timescale * 2;
  let seq = startSeq;
  let i = 0;
  while (i < samples.length) {
    const start = i;
    let dur = 0;
    while (i < samples.length) {
      dur += samples[i].duration;
      i++;
      if (dur >= targetDur && (i >= samples.length || samples[i].isSync)) break;
    }
    frags.push(buildFragmentFromSamples(null, samples.slice(start, i), trackId, seq++, timescale));
  }
  return frags;
}

/**
 * Remux an MPEG-TS buffer into a fragmented MP4 (.mp4) or audio-only (.m4a).
 * @param {Uint8Array} tsBytes
 * @param {{ audioOnly?: boolean }} opts
 * @returns {Uint8Array}
 */
export function remuxTsToMp4(tsBytes, { audioOnly = false } = {}) {
  const { videoFrames, audioFrames } = demuxMpegTs(tsBytes);

  let sps = null;
  let pps = null;
  const videoSamples = [];

  if (!audioOnly && videoFrames.length > 0) {
    const baseDts = videoFrames[0].dts || videoFrames[0].pts || 0;
    for (let i = 0; i < videoFrames.length; i++) {
      const f = videoFrames[i];
      const nalus = splitAnnexBNalus(f.payload);
      const avccParts = [];
      let isSync = false;

      for (const nalu of nalus) {
        if (nalu.byteLength === 0) continue;
        const nalType = nalu[0] & 0x1f;
        if (nalType === 7 && !sps) sps = nalu;
        else if (nalType === 8 && !pps) pps = nalu;
        if (nalType === 5) isSync = true;
        if (nalType !== 9) {
          const lenBuf = new Uint8Array(4);
          writeU32(lenBuf, 0, nalu.byteLength);
          avccParts.push(lenBuf, nalu);
        }
      }
      if (avccParts.length === 0) continue;
      const data = concatBytes(avccParts);
      const nextDts = i + 1 < videoFrames.length ? videoFrames[i + 1].dts : f.dts + 3000;
      const dur = Math.max(1, nextDts - f.dts) || 3000;
      videoSamples.push({
        data,
        size: data.byteLength,
        duration: dur,
        decodeTime: Math.max(0, f.dts - baseDts),
        isSync
      });
    }
  }

  const aac = audioFrames.length > 0 ? extractAacFrames(audioFrames) : { config: null, samples: [] };
  const hasVideo = !audioOnly && videoSamples.length > 0 && sps && pps;
  const hasAudio = aac.samples.length > 0 && aac.config;

  if (!hasVideo && !hasAudio) {
    throw new Error('No supported H.264 or AAC streams found in MPEG-TS');
  }

  const traks = [];
  const trexes = [];
  const allFrags = [];
  let nextTrackId = 1;
  let totalDur90k = 0;

  if (hasVideo) {
    const vidTrackId = nextTrackId++;
    const { width, height } = parseSpsDimensions(sps);
    const vDur = videoSamples.reduce((acc, s) => acc + s.duration, 0);
    totalDur90k = Math.max(totalDur90k, vDur);
    traks.push(buildVideoTrak(vidTrackId, sps, pps, width, height, vDur));
    trexes.push(makeTrex(vidTrackId));
    allFrags.push(...chunkSamples(videoSamples, vidTrackId, 90000, 1));
  }

  if (hasAudio) {
    const audTrackId = nextTrackId++;
    const aDur = aac.samples.reduce((acc, s) => acc + s.duration, 0);
    totalDur90k = Math.max(totalDur90k, Math.round((aDur * 90000) / aac.config.sampleRate));
    traks.push(buildAudioTrak(audTrackId, aac.config, aDur));
    trexes.push(makeTrex(audTrackId));
    allFrags.push(...chunkSamples(aac.samples, audTrackId, aac.config.sampleRate, allFrags.length + 1));
  }

  allFrags.sort((a, b) => a.timeSec - b.timeSec);

  const ftyp = makeDefaultFtyp(audioOnly && !hasVideo ? 'M4A ' : 'isom');
  const moov = makeBox('moov', makeMvhd(90000, totalDur90k, nextTrackId), ...traks, makeBox('mvex', ...trexes));
  return concatBytes([ftyp, moov, ...allFrags.map((f) => f.bytes)]);
}
