/**
 * Pure-JS ISO BMFF / fMP4 parser & multi-track muxer.
 * Merges separate video + audio MP4/fMP4 streams (DASH, HLS-fMP4, YouTube)
 * into a single valid fragmented MP4 (.mp4) or audio-only (.m4a).
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('ascii');

export function readU32(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

export function readI32(buf, off) {
  return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
}

export function readU64(buf, off) {
  const hi = readU32(buf, off);
  const lo = readU32(buf, off + 4);
  return hi * 0x100000000 + lo;
}

export function writeU32(buf, off, val) {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

export function writeU64(buf, off, val) {
  const hi = Math.floor(val / 0x100000000) >>> 0;
  const lo = (val >>> 0);
  writeU32(buf, off, hi);
  writeU32(buf, off + 4, lo);
}

export function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function makeBox(type, ...payloads) {
  let payloadLen = 0;
  for (const p of payloads) payloadLen += p.byteLength;
  const out = new Uint8Array(8 + payloadLen);
  writeU32(out, 0, out.byteLength);
  out.set(TEXT_ENCODER.encode(type), 4);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

export function makeFullBox(type, version, flags, ...payloads) {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeBox(type, vf, ...payloads);
}

/**
 * Parse top-level or container ISO BMFF boxes in [start, end).
 */
export function parseBoxes(buf, start = 0, end = buf.byteLength) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32(buf, pos);
    const type = TEXT_DECODER.decode(buf.subarray(pos + 4, pos + 8));
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readU64(buf, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({
      type,
      offset: pos,
      size,
      headerSize,
      dataStart: pos + headerSize,
      dataEnd: pos + size
    });
    pos += size;
  }
  return boxes;
}

function findBox(buf, type, start = 0, end = buf.byteLength) {
  return parseBoxes(buf, start, end).find((b) => b.type === type) || null;
}

function findBoxes(buf, type, start = 0, end = buf.byteLength) {
  return parseBoxes(buf, start, end).filter((b) => b.type === type);
}

/**
 * Rewrite `tkhd.track_ID` inside a `trak` box and return updated `trak` bytes + timescale.
 */
function rewriteTrakTrackId(buf, trakBox, newTrackId) {
  const children = parseBoxes(buf, trakBox.dataStart, trakBox.dataEnd);
  let timescale = 90000;
  const outChildren = [];

  for (const child of children) {
    if (child.type === 'tkhd') {
      const copy = buf.slice(child.offset, child.dataEnd);
      const version = copy[child.headerSize];
      const trackIdOff = child.headerSize + (version === 1 ? 20 : 12);
      writeU32(copy, trackIdOff, newTrackId);
      // Ensure track_enabled | track_in_movie | track_in_preview flags are set
      copy[child.headerSize + 3] |= 0x07;
      outChildren.push(copy);
    } else if (child.type === 'mdia') {
      const mdiaChildren = parseBoxes(buf, child.dataStart, child.dataEnd);
      const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
      if (mdhd) {
        const v = buf[mdhd.dataStart];
        const tsOff = mdhd.dataStart + (v === 1 ? 20 : 12);
        timescale = readU32(buf, tsOff) || 90000;
      }
      outChildren.push(buf.subarray(child.offset, child.dataEnd));
    } else {
      outChildren.push(buf.subarray(child.offset, child.dataEnd));
    }
  }

  return {
    trakBytes: makeBox('trak', ...outChildren),
    timescale
  };
}

/**
 * Strip `stbl` sample tables to empty boxes inside a `trak` when converting non-fragmented MP4 to fMP4.
 */
function stripTrakSampleTables(trakBytes) {
  const trakBox = parseBoxes(trakBytes)[0];
  const children = parseBoxes(trakBytes, trakBox.dataStart, trakBox.dataEnd);
  const out = [];
  for (const ch of children) {
    if (ch.type !== 'mdia') {
      out.push(trakBytes.subarray(ch.offset, ch.dataEnd));
      continue;
    }
    const mdiaCh = parseBoxes(trakBytes, ch.dataStart, ch.dataEnd);
    const mdiaOut = [];
    for (const mc of mdiaCh) {
      if (mc.type !== 'minf') {
        mdiaOut.push(trakBytes.subarray(mc.offset, mc.dataEnd));
        continue;
      }
      const minfCh = parseBoxes(trakBytes, mc.dataStart, mc.dataEnd);
      const minfOut = [];
      for (const mfc of minfCh) {
        if (mfc.type !== 'stbl') {
          minfOut.push(trakBytes.subarray(mfc.offset, mfc.dataEnd));
          continue;
        }
        const stblCh = parseBoxes(trakBytes, mfc.dataStart, mfc.dataEnd);
        const stsd = stblCh.find((b) => b.type === 'stsd');
        const zero4 = new Uint8Array(4);
        const zero8 = new Uint8Array(8);
        minfOut.push(
          makeBox(
            'stbl',
            stsd ? trakBytes.subarray(stsd.offset, stsd.dataEnd) : makeFullBox('stsd', 0, 0, zero4),
            makeFullBox('stts', 0, 0, zero4),
            makeFullBox('stsc', 0, 0, zero4),
            makeFullBox('stsz', 0, 0, zero8),
            makeFullBox('stco', 0, 0, zero4)
          )
        );
      }
      mdiaOut.push(makeBox('minf', ...minfOut));
    }
    out.push(makeBox('mdia', ...mdiaOut));
  }
  return makeBox('trak', ...out);
}

function makeDefaultTrex(trackId) {
  const payload = new Uint8Array(20);
  writeU32(payload, 0, trackId);
  writeU32(payload, 4, 1); // default_sample_description_index
  return makeFullBox('trex', 0, 0, payload);
}

function rewriteTrexTrackId(buf, trexBox, newTrackId) {
  const copy = buf.slice(trexBox.offset, trexBox.dataEnd);
  writeU32(copy, trexBox.headerSize + 4, newTrackId);
  return copy;
}

/**
 * Rewrite a fragmented `(moof, mdat)` pair so `tfhd.track_ID = newTrackId`,
 * `default-base-is-moof` is enabled, and `trun.data_offset` points accurately to `mdat` payload.
 */
function rewriteFragment(buf, moofBox, mdatBox, newTrackId, timescale) {
  const moofChildren = parseBoxes(buf, moofBox.dataStart, moofBox.dataEnd);
  let decodeTime = 0;

  const rebuildMoof = (trunDataOffset) => {
    const outMoofChildren = [];
    for (const mc of moofChildren) {
      if (mc.type !== 'traf') {
        outMoofChildren.push(buf.subarray(mc.offset, mc.dataEnd));
        continue;
      }
      const trafChildren = parseBoxes(buf, mc.dataStart, mc.dataEnd);
      const outTrafChildren = [];

      for (const tc of trafChildren) {
        if (tc.type === 'tfhd') {
          const oldFlags = (buf[tc.dataStart + 1] << 16) | (buf[tc.dataStart + 2] << 8) | buf[tc.dataStart + 3];
          let off = tc.dataStart + 8; // skip version/flags(4) + track_ID(4)
          if (oldFlags & 0x000001) off += 8; // drop base-data-offset
          const rest = buf.subarray(off, tc.dataEnd);
          const newFlags = (oldFlags & ~0x000001) | 0x020000; // default-base-is-moof
          const idBuf = new Uint8Array(4);
          writeU32(idBuf, 0, newTrackId);
          outTrafChildren.push(makeFullBox('tfhd', buf[tc.dataStart], newFlags, idBuf, rest));
        } else if (tc.type === 'tfdt') {
          const v = buf[tc.dataStart];
          decodeTime = v === 1 ? readU64(buf, tc.dataStart + 4) : readU32(buf, tc.dataStart + 4);
          outTrafChildren.push(buf.subarray(tc.offset, tc.dataEnd));
        } else if (tc.type === 'trun') {
          const oldFlags = (buf[tc.dataStart + 1] << 16) | (buf[tc.dataStart + 2] << 8) | buf[tc.dataStart + 3];
          const sampleCount = buf.subarray(tc.dataStart + 4, tc.dataStart + 8);
          let off = tc.dataStart + 8;
          if (oldFlags & 0x000001) off += 4; // skip old data_offset
          const rest = buf.subarray(off, tc.dataEnd);
          const newFlags = oldFlags | 0x000001; // ensure data-offset-present
          const dataOffBuf = new Uint8Array(4);
          writeU32(dataOffBuf, 0, trunDataOffset);
          outTrafChildren.push(makeFullBox('trun', buf[tc.dataStart], newFlags, sampleCount, dataOffBuf, rest));
        } else {
          outTrafChildren.push(buf.subarray(tc.offset, tc.dataEnd));
        }
      }
      outMoofChildren.push(makeBox('traf', ...outTrafChildren));
    }
    return makeBox('moof', ...outMoofChildren);
  };

  // Pass 1 computes exact moof byteLength; Pass 2 embeds exact trun data_offset = moofLen + mdatHeader
  const mdatHdrSize = mdatBox.headerSize || 8;
  const probeMoof = rebuildMoof(0);
  const finalMoof = rebuildMoof(probeMoof.byteLength + mdatHdrSize);
  const mdatBytes = buf.subarray(mdatBox.offset, mdatBox.dataEnd);

  return {
    timeSec: decodeTime / (timescale || 90000),
    bytes: concatBytes([finalMoof, mdatBytes])
  };
}

function rewriteFragmentSequenceNumber(fragBytes, seqNum) {
  const top = parseBoxes(fragBytes);
  const moof = top.find((b) => b.type === 'moof');
  if (!moof) return fragBytes;
  const mfhd = findBox(fragBytes, 'mfhd', moof.dataStart, moof.dataEnd);
  if (mfhd && mfhd.dataStart + 8 <= mfhd.dataEnd) {
    writeU32(fragBytes, mfhd.dataStart + 4, seqNum);
  }
  return fragBytes;
}

/**
 * Convert a non-fragmented single-track MP4 (`moov` with `stbl` + `mdat`) into fMP4 fragments.
 */
function convertNonFragmentedToFragments(buf, trakBox, trackId, timescale) {
  const mdia = findBox(buf, 'mdia', trakBox.dataStart, trakBox.dataEnd);
  const minf = mdia ? findBox(buf, 'minf', mdia.dataStart, mdia.dataEnd) : null;
  const stbl = minf ? findBox(buf, 'stbl', minf.dataStart, minf.dataEnd) : null;
  if (!stbl) return [];

  const stts = findBox(buf, 'stts', stbl.dataStart, stbl.dataEnd);
  const stsz = findBox(buf, 'stsz', stbl.dataStart, stbl.dataEnd);
  const stsc = findBox(buf, 'stsc', stbl.dataStart, stbl.dataEnd);
  const stco = findBox(buf, 'stco', stbl.dataStart, stbl.dataEnd);
  const co64 = findBox(buf, 'co64', stbl.dataStart, stbl.dataEnd);
  const stss = findBox(buf, 'stss', stbl.dataStart, stbl.dataEnd);
  if (!stts || !stsz || !stsc || (!stco && !co64)) return [];

  // Sample durations
  const sttsCount = readU32(buf, stts.dataStart + 4);
  const durations = [];
  for (let i = 0; i < sttsCount; i++) {
    const cnt = readU32(buf, stts.dataStart + 8 + i * 8);
    const dur = readU32(buf, stts.dataStart + 12 + i * 8);
    for (let k = 0; k < cnt; k++) durations.push(dur);
  }

  // Sample sizes
  const defaultSize = readU32(buf, stsz.dataStart + 4);
  const sampleCount = readU32(buf, stsz.dataStart + 8);
  const sizes = [];
  for (let i = 0; i < sampleCount; i++) {
    sizes.push(defaultSize !== 0 ? defaultSize : readU32(buf, stsz.dataStart + 12 + i * 4));
  }

  // Chunk offsets
  const chunkOffsets = [];
  if (stco) {
    const cnt = readU32(buf, stco.dataStart + 4);
    for (let i = 0; i < cnt; i++) chunkOffsets.push(readU32(buf, stco.dataStart + 8 + i * 4));
  } else {
    const cnt = readU32(buf, co64.dataStart + 4);
    for (let i = 0; i < cnt; i++) chunkOffsets.push(readU64(buf, co64.dataStart + 8 + i * 8));
  }

  // Sample-to-chunk mapping
  const stscCount = readU32(buf, stsc.dataStart + 4);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: readU32(buf, stsc.dataStart + 8 + i * 12),
      samplesPerChunk: readU32(buf, stsc.dataStart + 12 + i * 12)
    });
  }

  // Sync samples (keyframes)
  const syncSet = new Set();
  if (stss) {
    const cnt = readU32(buf, stss.dataStart + 4);
    for (let i = 0; i < cnt; i++) syncSet.add(readU32(buf, stss.dataStart + 8 + i * 4) - 1);
  }

  // Build sample offsets
  const samples = [];
  let sampleIdx = 0;
  let decodeTime = 0;
  for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
    const chunkNum = c + 1;
    let spc = 1;
    for (let e = stscEntries.length - 1; e >= 0; e--) {
      if (chunkNum >= stscEntries[e].firstChunk) {
        spc = stscEntries[e].samplesPerChunk;
        break;
      }
    }
    let byteOff = chunkOffsets[c];
    for (let s = 0; s < spc && sampleIdx < sampleCount; s++) {
      const sz = sizes[sampleIdx];
      const dur = durations[sampleIdx] || 0;
      const isSync = syncSet.size === 0 || syncSet.has(sampleIdx);
      samples.push({ offset: byteOff, size: sz, duration: dur, decodeTime, isSync });
      byteOff += sz;
      decodeTime += dur;
      sampleIdx += 1;
    }
  }

  // Group into ~2-second fragments
  const fragments = [];
  const targetDur = timescale * 2;
  let seq = 1;
  let idx = 0;
  while (idx < samples.length) {
    const startIdx = idx;
    let fragDur = 0;
    while (idx < samples.length) {
      fragDur += samples[idx].duration;
      idx += 1;
      if (fragDur >= targetDur && (idx >= samples.length || samples[idx].isSync)) break;
    }
    const slice = samples.slice(startIdx, idx);
    fragments.push(buildFragmentFromSamples(buf, slice, trackId, seq++, timescale));
  }
  return fragments;
}

export function buildFragmentFromSamples(sourceBuf, samples, trackId, seqNum, timescale) {
  const mfhdPayload = new Uint8Array(4);
  writeU32(mfhdPayload, 0, seqNum);
  const mfhd = makeFullBox('mfhd', 0, 0, mfhdPayload);

  const tfhdPayload = new Uint8Array(4);
  writeU32(tfhdPayload, 0, trackId);
  const tfhd = makeFullBox('tfhd', 0, 0x020000, tfhdPayload); // default-base-is-moof

  const tfdtPayload = new Uint8Array(8);
  writeU64(tfdtPayload, 0, samples[0].decodeTime);
  const tfdt = makeFullBox('tfdt', 1, 0, tfdtPayload);

  // trun flags: data-offset(0x1) + duration(0x100) + size(0x200) + flags(0x400)
  const trunFlags = 0x000701;
  const makeTrun = (dataOffset) => {
    const payload = new Uint8Array(8 + samples.length * 12);
    writeU32(payload, 0, samples.length);
    writeU32(payload, 4, dataOffset);
    let p = 8;
    for (const s of samples) {
      writeU32(payload, p, s.duration);
      writeU32(payload, p + 4, s.size);
      writeU32(payload, p + 8, s.isSync ? 0x02000000 : 0x01010000);
      p += 12;
    }
    return makeFullBox('trun', 0, trunFlags, payload);
  };

  const probeMoof = makeBox('moof', mfhd, makeBox('traf', tfhd, tfdt, makeTrun(0)));
  const finalMoof = makeBox('moof', mfhd, makeBox('traf', tfhd, tfdt, makeTrun(probeMoof.byteLength + 8)));

  let mdatSize = 0;
  for (const s of samples) mdatSize += s.size;
  const mdatPayload = new Uint8Array(mdatSize);
  let pos = 0;
  for (const s of samples) {
    if (s.data) {
      mdatPayload.set(s.data, pos);
    } else {
      mdatPayload.set(sourceBuf.subarray(s.offset, s.offset + s.size), pos);
    }
    pos += s.size;
  }
  const mdat = makeBox('mdat', mdatPayload);

  return {
    timeSec: samples[0].decodeTime / (timescale || 90000),
    bytes: concatBytes([finalMoof, mdat])
  };
}

function extractTrackData(buf, targetTrackId) {
  const top = parseBoxes(buf);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('MP4 stream missing moov box');

  const moovChildren = parseBoxes(buf, moov.dataStart, moov.dataEnd);
  const mvhd = moovChildren.find((b) => b.type === 'mvhd');
  const trak = moovChildren.find((b) => b.type === 'trak');
  if (!trak) throw new Error('MP4 moov missing trak box');

  const mvex = moovChildren.find((b) => b.type === 'mvex');
  const trex = mvex ? findBox(buf, 'trex', mvex.dataStart, mvex.dataEnd) : null;

  const { trakBytes: rewrittenTrak, timescale } = rewriteTrakTrackId(buf, trak, targetTrackId);

  // Collect moof + mdat pairs if fragmented (allow optional free/skip/emsg boxes between moof and mdat)
  const fragments = [];
  for (let i = 0; i < top.length; i++) {
    if (top[i].type === 'moof') {
      let j = i + 1;
      while (j < top.length && ['free', 'skip', 'emsg'].includes(top[j].type)) j++;
      if (j < top.length && top[j].type === 'mdat') {
        fragments.push(rewriteFragment(buf, top[i], top[j], targetTrackId, timescale));
        i = j;
      }
    }
  }

  let finalTrakBytes = rewrittenTrak;
  let finalFragments = fragments;
  if (fragments.length === 0) {
    finalFragments = convertNonFragmentedToFragments(buf, trak, targetTrackId, timescale);
    finalTrakBytes = stripTrakSampleTables(rewrittenTrak);
  }

  const finalTrex = trex ? rewriteTrexTrackId(buf, trex, targetTrackId) : makeDefaultTrex(targetTrackId);

  return {
    ftyp: top.find((b) => b.type === 'ftyp'),
    mvhd: mvhd ? buf.slice(mvhd.offset, mvhd.dataEnd) : null,
    trakBytes: finalTrakBytes,
    trexBytes: finalTrex,
    fragments: finalFragments
  };
}

/**
 * Merge a video MP4/fMP4 buffer and an optional audio MP4/fMP4 buffer into one playable fMP4.
 * @param {Uint8Array} videoBuf
 * @param {Uint8Array | null} audioBuf
 * @returns {Uint8Array}
 */
export function mergeMp4Tracks(videoBuf, audioBuf = null) {
  const v = extractTrackData(videoBuf, 1);
  if (v.fragments.length === 0) {
    throw new Error('Видеопоток MP4 не содержит медиафрагментов');
  }
  const a = audioBuf ? extractTrackData(audioBuf, 2) : null;
  if (a && a.fragments.length === 0) {
    throw new Error('Аудиопоток MP4 не содержит аудиоданных');
  }

  const ftyp = makeDefaultFtyp('isom');

  const mvhd = v.mvhd ? v.mvhd.slice() : new Uint8Array(0);
  if (mvhd.byteLength >= 108) {
    const version = mvhd[8];
    const nextTrackOff = version === 1 ? 116 : 104;
    if (nextTrackOff + 4 <= mvhd.byteLength) {
      writeU32(mvhd, nextTrackOff, a ? 3 : 2);
    }
  }

  const mvexChildren = [v.trexBytes];
  const moovChildren = [mvhd, v.trakBytes];
  if (a) {
    moovChildren.push(a.trakBytes);
    mvexChildren.push(a.trexBytes);
  }
  moovChildren.push(makeBox('mvex', ...mvexChildren));
  const moov = makeBox('moov', ...moovChildren);

  const allFrags = [...v.fragments, ...(a ? a.fragments : [])];
  allFrags.sort((x, y) => x.timeSec - y.timeSec);
  const sequencedFrags = allFrags.map((f, idx) => rewriteFragmentSequenceNumber(f.bytes, idx + 1));

  return concatBytes([ftyp, moov, ...sequencedFrags]);
}

/**
 * Remux a single audio fMP4/MP4 buffer as a clean .m4a file.
 * @param {Uint8Array} audioBuf
 * @returns {Uint8Array}
 */
export function remuxAudioToM4a(audioBuf) {
  const a = extractTrackData(audioBuf, 1);
  const ftyp = makeDefaultFtyp('M4A ');
  const mvhd = a.mvhd ? a.mvhd.slice() : new Uint8Array(0);
  if (mvhd.byteLength >= 108) {
    const version = mvhd[8];
    const nextTrackOff = version === 1 ? 116 : 104;
    if (nextTrackOff + 4 <= mvhd.byteLength) writeU32(mvhd, nextTrackOff, 2);
  }
  const moov = makeBox('moov', mvhd, a.trakBytes, makeBox('mvex', a.trexBytes));
  return concatBytes([ftyp, moov, ...a.fragments.map((f) => f.bytes)]);
}

export function makeDefaultFtyp(majorBrand = 'isom') {
  const payload = new Uint8Array(24);
  payload.set(TEXT_ENCODER.encode(majorBrand.padEnd(4, ' ').slice(0, 4)), 0);
  writeU32(payload, 4, 0x200);
  payload.set(TEXT_ENCODER.encode('isomiso2avc1mp41'), 8);
  return makeBox('ftyp', payload);
}
