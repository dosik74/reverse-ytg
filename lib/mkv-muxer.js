/**
 * Pure-JS EBML / Matroska (.mkv) & WebM (.webm) muxer and track merger.
 * Supports merging WebM/MKV streams (VP8/VP9/AV1 + Opus/Vorbis),
 * packaging fMP4 tracks (H.264/HEVC/AV1/AAC/Opus) into Matroska .mkv,
 * and embedding UTF-8 subtitles (S_TEXT/UTF8).
 */

import { concatBytes, parseBoxes, readI32, readU32, readU64 } from './mp4-muxer.js';
import { parseSubtitleCues } from './subtitles.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8');

// EBML Element IDs
const ID = {
  EBML: [0x1a, 0x45, 0xdf, 0xa3],
  EBMLVersion: [0x42, 0x86],
  EBMLReadVersion: [0x42, 0xf7],
  EBMLMaxIDLength: [0x42, 0xf2],
  EBMLMaxSizeLength: [0x42, 0xf3],
  DocType: [0x42, 0x82],
  DocTypeVersion: [0x42, 0x87],
  DocTypeReadVersion: [0x42, 0x85],

  Segment: [0x18, 0x53, 0x80, 0x67],
  Info: [0x15, 0x49, 0xa9, 0x66],
  TimecodeScale: [0x2a, 0xd7, 0xb1],
  MuxingApp: [0x4d, 0x80],
  WritingApp: [0x57, 0x41],
  Duration: [0x44, 0x89],

  Tracks: [0x16, 0x54, 0xae, 0x6b],
  TrackEntry: [0xae],
  TrackNumber: [0xd7],
  TrackUID: [0x73, 0xc5],
  TrackType: [0x83],
  FlagLacing: [0x9c],
  Language: [0x22, 0xb5, 0x9c],
  CodecID: [0x86],
  CodecPrivate: [0x63, 0xa2],
  Video: [0xe0],
  PixelWidth: [0xb0],
  PixelHeight: [0xba],
  Audio: [0xe1],
  SamplingFrequency: [0xb5],
  Channels: [0x9f],

  Cluster: [0x1f, 0x43, 0xb6, 0x75],
  Timecode: [0xe7],
  SimpleBlock: [0xa3],
  BlockGroup: [0xa0],
  Block: [0xa1],
  BlockDuration: [0x9b]
};

function encodeVintLength(len) {
  if (len < 0x7f) return new Uint8Array([len | 0x80]);
  if (len < 0x3fff) return new Uint8Array([((len >> 8) & 0x3f) | 0x40, len & 0xff]);
  if (len < 0x1fffff) return new Uint8Array([((len >> 16) & 0x1f) | 0x20, (len >> 8) & 0xff, len & 0xff]);
  if (len < 0x0fffffff) {
    return new Uint8Array([
      ((len >> 24) & 0x0f) | 0x10,
      (len >> 16) & 0xff,
      (len >> 8) & 0xff,
      len & 0xff
    ]);
  }
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let v = len;
  for (let i = 7; i >= 1; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return out;
}

function encodeUint(val) {
  if (val === 0) return new Uint8Array([0]);
  const bytes = [];
  let v = val;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function encodeFloat64(val) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, val, false);
  return b;
}

function ebmlEl(idBytes, data) {
  const id = new Uint8Array(idBytes);
  const len = encodeVintLength(data.byteLength);
  return concatBytes([id, len, data]);
}

function ebmlMaster(idBytes, ...children) {
  return ebmlEl(idBytes, concatBytes(children));
}

function ebmlUint(idBytes, val) {
  return ebmlEl(idBytes, encodeUint(val));
}

function ebmlStr(idBytes, str) {
  return ebmlEl(idBytes, TEXT_ENCODER.encode(str));
}

function readEbmlVint(buf, pos, keepMarker = false) {
  if (pos >= buf.byteLength) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let width = 1;
  let mask = 0x80;
  while (width <= 8 && (first & mask) === 0) {
    mask >>= 1;
    width++;
  }
  if (width > 8 || pos + width > buf.byteLength) return null;
  let val = keepMarker ? first : (first & (mask - 1));
  let allOnes = !keepMarker && val === (mask - 1);
  for (let i = 1; i < width; i++) {
    val = val * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value: allOnes ? -1 : val, length: width };
}

function parseEbmlChildren(buf, start, end) {
  const items = [];
  let pos = start;
  while (pos < end) {
    const idV = readEbmlVint(buf, pos, true);
    if (!idV) break;
    const sizeV = readEbmlVint(buf, pos + idV.length, false);
    if (!sizeV) break;
    const dataStart = pos + idV.length + sizeV.length;
    const dataEnd = sizeV.value === -1 ? end : Math.min(end, dataStart + sizeV.value);
    items.push({ id: idV.value, dataStart, dataEnd });
    if (dataEnd <= pos) break;
    pos = dataEnd;
  }
  return items;
}

function readUintBytes(buf, start, end) {
  let v = 0;
  for (let i = start; i < end; i++) v = v * 256 + buf[i];
  return v;
}

function readFloatBytes(buf, start, end) {
  const len = end - start;
  const dv = new DataView(buf.buffer, buf.byteOffset + start, len);
  if (len === 4) return dv.getFloat32(0, false);
  if (len === 8) return dv.getFloat64(0, false);
  return 0;
}

/**
 * Parse a WebM / Matroska buffer into track metadata and frames.
 */
export function parseEbmlStream(buf) {
  const top = parseEbmlChildren(buf, 0, buf.byteLength);
  const segment = top.find((e) => e.id === 0x18538067);
  if (!segment) throw new Error('Invalid WebM/MKV: missing Segment');

  let timecodeScale = 1000000;
  const tracks = new Map();
  const frames = [];

  for (const el of parseEbmlChildren(buf, segment.dataStart, segment.dataEnd)) {
    if (el.id === 0x1549a966) {
      // Info
      for (const infoEl of parseEbmlChildren(buf, el.dataStart, el.dataEnd)) {
        if (infoEl.id === 0x2ad7b1) {
          timecodeScale = readUintBytes(buf, infoEl.dataStart, infoEl.dataEnd) || 1000000;
        }
      }
    } else if (el.id === 0x1654ae6b) {
      // Tracks
      for (const te of parseEbmlChildren(buf, el.dataStart, el.dataEnd)) {
        if (te.id !== 0xae) continue;
        const t = { trackNumber: 1, trackType: 1, codecId: '', codecPrivate: null, width: 0, height: 0, sampleRate: 48000, channels: 2, lang: 'und' };
        for (const f of parseEbmlChildren(buf, te.dataStart, te.dataEnd)) {
          if (f.id === 0xd7) t.trackNumber = readUintBytes(buf, f.dataStart, f.dataEnd);
          else if (f.id === 0x83) t.trackType = readUintBytes(buf, f.dataStart, f.dataEnd);
          else if (f.id === 0x86) t.codecId = TEXT_DECODER.decode(buf.subarray(f.dataStart, f.dataEnd));
          else if (f.id === 0x63a2) t.codecPrivate = buf.slice(f.dataStart, f.dataEnd);
          else if (f.id === 0x22b59c) t.lang = TEXT_DECODER.decode(buf.subarray(f.dataStart, f.dataEnd));
          else if (f.id === 0xe0) {
            for (const vf of parseEbmlChildren(buf, f.dataStart, f.dataEnd)) {
              if (vf.id === 0xb0) t.width = readUintBytes(buf, vf.dataStart, vf.dataEnd);
              else if (vf.id === 0xba) t.height = readUintBytes(buf, vf.dataStart, vf.dataEnd);
            }
          } else if (f.id === 0xe1) {
            for (const af of parseEbmlChildren(buf, f.dataStart, f.dataEnd)) {
              if (af.id === 0xb5) t.sampleRate = readFloatBytes(buf, af.dataStart, af.dataEnd);
              else if (af.id === 0x9f) t.channels = readUintBytes(buf, af.dataStart, af.dataEnd);
            }
          }
        }
        tracks.set(t.trackNumber, t);
      }
    } else if (el.id === 0x1f43b675) {
      // Cluster
      let clusterTc = 0;
      for (const ce of parseEbmlChildren(buf, el.dataStart, el.dataEnd)) {
        if (ce.id === 0xe7) {
          clusterTc = readUintBytes(buf, ce.dataStart, ce.dataEnd);
        } else if (ce.id === 0xa3) {
          const parsed = parseSimpleBlock(buf, ce.dataStart, ce.dataEnd, clusterTc, timecodeScale);
          if (parsed) frames.push(parsed);
        } else if (ce.id === 0xa0) {
          for (const bge of parseEbmlChildren(buf, ce.dataStart, ce.dataEnd)) {
            if (bge.id === 0xa1) {
              const parsed = parseSimpleBlock(buf, bge.dataStart, bge.dataEnd, clusterTc, timecodeScale, true);
              if (parsed) frames.push(parsed);
            }
          }
        }
      }
    }
  }

  return { tracks: [...tracks.values()], frames };
}

function parseSimpleBlock(buf, start, end, clusterTc, timecodeScale, isBlock = false) {
  const trkV = readEbmlVint(buf, start, false);
  if (!trkV || start + trkV.length + 3 > end) return null;
  const off = start + trkV.length;
  const relTc = new DataView(buf.buffer, buf.byteOffset + off, 2).getInt16(0, false);
  const flags = buf[off + 2];
  const isKeyframe = isBlock ? true : (flags & 0x80) !== 0;
  const tcMs = Math.round(((clusterTc + relTc) * timecodeScale) / 1000000);
  return {
    trackNumber: trkV.value,
    timeMs: tcMs,
    isKeyframe,
    data: buf.subarray(off + 3, end)
  };
}

/**
 * Extract frames and codec info from a fragmented/non-fragmented MP4 buffer for MKV muxing.
 */
export function extractMp4FramesForMkv(buf) {
  const top = parseBoxes(buf);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('MP4 missing moov');
  const moovCh = parseBoxes(buf, moov.dataStart, moov.dataEnd);
  const trak = moovCh.find((b) => b.type === 'trak');
  if (!trak) throw new Error('MP4 missing trak');

  const mdia = parseBoxes(buf, trak.dataStart, trak.dataEnd).find((b) => b.type === 'mdia');
  const mdiaCh = parseBoxes(buf, mdia.dataStart, mdia.dataEnd);
  const mdhd = mdiaCh.find((b) => b.type === 'mdhd');
  const hdlr = mdiaCh.find((b) => b.type === 'hdlr');
  const minf = mdiaCh.find((b) => b.type === 'minf');

  const mdhdV = buf[mdhd.dataStart];
  const timescale = readU32(buf, mdhd.dataStart + (mdhdV === 1 ? 20 : 12)) || 90000;
  const handlerType = TEXT_DECODER.decode(buf.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12));

  const stbl = parseBoxes(buf, minf.dataStart, minf.dataEnd).find((b) => b.type === 'minf' || b.type === 'stbl')
    || parseBoxes(buf, minf.dataStart, minf.dataEnd).find((b) => b.type === 'stbl');
  const stsd = parseBoxes(buf, stbl.dataStart, stbl.dataEnd).find((b) => b.type === 'stsd');
  const sampleEntry = parseBoxes(buf, stsd.dataStart + 8, stsd.dataEnd)[0];

  const track = {
    trackNumber: 1,
    trackType: handlerType === 'soun' ? 2 : 1,
    codecId: mapMp4CodecToMkv(sampleEntry?.type || ''),
    codecPrivate: null,
    width: 0,
    height: 0,
    sampleRate: 48000,
    channels: 2,
    lang: 'und'
  };

  if (sampleEntry) {
    if (track.trackType === 1) {
      const dv = new DataView(buf.buffer, buf.byteOffset + sampleEntry.dataStart, sampleEntry.dataEnd - sampleEntry.dataStart);
      track.width = dv.getUint16(24, false);
      track.height = dv.getUint16(26, false);
      const childBoxes = parseBoxes(buf, sampleEntry.dataStart + 78, sampleEntry.dataEnd);
      const cfg = childBoxes.find((b) => ['avcC', 'hvcC', 'av1C', 'vpcC'].includes(b.type));
      if (cfg) track.codecPrivate = buf.slice(cfg.dataStart, cfg.dataEnd);
    } else {
      const dv = new DataView(buf.buffer, buf.byteOffset + sampleEntry.dataStart, sampleEntry.dataEnd - sampleEntry.dataStart);
      track.channels = dv.getUint16(16, false) || 2;
      track.sampleRate = (dv.getUint32(24, false) >>> 16) || 48000;
      const childBoxes = parseBoxes(buf, sampleEntry.dataStart + 28, sampleEntry.dataEnd);
      const esds = childBoxes.find((b) => b.type === 'esds');
      const dOps = childBoxes.find((b) => b.type === 'dOps');
      if (dOps) track.codecPrivate = buf.slice(dOps.dataStart, dOps.dataEnd);
      else if (esds) track.codecPrivate = extractAudioSpecificConfigFromEsds(buf.subarray(esds.dataStart + 4, esds.dataEnd));
    }
  }

  const frames = [];
  for (let i = 0; i < top.length; i++) {
    if (top[i].type === 'moof' && top[i + 1]?.type === 'mdat') {
      const moof = top[i];
      const mdat = top[i + 1];
      const traf = parseBoxes(buf, moof.dataStart, moof.dataEnd).find((b) => b.type === 'traf');
      if (!traf) continue;
      const trafCh = parseBoxes(buf, traf.dataStart, traf.dataEnd);
      const tfhd = trafCh.find((b) => b.type === 'tfhd');
      const tfdt = trafCh.find((b) => b.type === 'tfdt');
      const trun = trafCh.find((b) => b.type === 'trun');
      if (!trun) continue;

      let defDur = 0;
      let defSize = 0;
      if (tfhd) {
        const flags = (buf[tfhd.dataStart + 1] << 16) | (buf[tfhd.dataStart + 2] << 8) | buf[tfhd.dataStart + 3];
        let p = tfhd.dataStart + 8;
        if (flags & 0x01) p += 8;
        if (flags & 0x02) p += 4;
        if (flags & 0x08) { defDur = readU32(buf, p); p += 4; }
        if (flags & 0x10) { defSize = readU32(buf, p); p += 4; }
      }

      let baseTime = 0;
      if (tfdt) {
        const v = buf[tfdt.dataStart];
        baseTime = v === 1 ? readU64(buf, tfdt.dataStart + 4) : readU32(buf, tfdt.dataStart + 4);
      }

      const trunFlags = (buf[trun.dataStart + 1] << 16) | (buf[trun.dataStart + 2] << 8) | buf[trun.dataStart + 3];
      const count = readU32(buf, trun.dataStart + 4);
      let tp = trun.dataStart + 8;
      if (trunFlags & 0x000001) tp += 4;
      if (trunFlags & 0x000004) tp += 4;

      let dataPos = mdat.dataStart;
      let curTime = baseTime;
      for (let s = 0; s < count; s++) {
        const dur = (trunFlags & 0x000100) ? readU32(buf, tp) : defDur;
        if (trunFlags & 0x000100) tp += 4;
        const size = (trunFlags & 0x000200) ? readU32(buf, tp) : defSize;
        if (trunFlags & 0x000200) tp += 4;
        const sFlags = (trunFlags & 0x000400) ? readU32(buf, tp) : 0;
        if (trunFlags & 0x000400) tp += 4;
        const cts = (trunFlags & 0x000800) ? readI32(buf, tp) : 0;
        if (trunFlags & 0x000800) tp += 4;

        const isSync = track.trackType === 2 || ((sFlags & 0x00010000) === 0);
        frames.push({
          trackNumber: 1,
          timeMs: Math.round(((curTime + cts) * 1000) / timescale),
          isKeyframe: isSync,
          data: buf.subarray(dataPos, dataPos + size)
        });
        dataPos += size;
        curTime += dur;
      }
    }
  }

  return { tracks: [track], frames };
}

function extractAudioSpecificConfigFromEsds(esdsBody) {
  for (let i = 0; i + 2 < esdsBody.byteLength; i++) {
    if (esdsBody[i] === 0x05) {
      let j = i + 1;
      let len = 0;
      for (let k = 0; k < 4 && j < esdsBody.byteLength; k++) {
        const b = esdsBody[j++];
        len = (len << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      if (j + len <= esdsBody.byteLength) return esdsBody.slice(j, j + len);
    }
  }
  return new Uint8Array([0x11, 0x90]);
}

function mapMp4CodecToMkv(fourcc) {
  switch (fourcc) {
    case 'avc1':
    case 'avc3': return 'V_MPEG4/ISO/AVC';
    case 'hvc1':
    case 'hev1': return 'V_MPEGH/ISO/HEVC';
    case 'vp09': return 'V_VP9';
    case 'vp08': return 'V_VP8';
    case 'av01': return 'V_AV1';
    case 'mp4a': return 'A_AAC';
    case 'Opus': return 'A_OPUS';
    default: return `V_${fourcc || 'UNKNOWN'}`;
  }
}

export function detectContainerMagic(buf) {
  if (buf.byteLength >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'ebml';
  }
  if (buf.byteLength >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    return 'mp4';
  }
  return 'unknown';
}

function buildTrackEntry(track) {
  const parts = [
    ebmlUint(ID.TrackNumber, track.trackNumber),
    ebmlUint(ID.TrackUID, track.trackNumber * 1001),
    ebmlUint(ID.TrackType, track.trackType),
    ebmlUint(ID.FlagLacing, 0),
    ebmlStr(ID.CodecID, track.codecId)
  ];
  if (track.lang && track.lang !== 'und') {
    parts.push(ebmlStr(ID.Language, track.lang));
  }
  if (track.codecPrivate && track.codecPrivate.byteLength > 0) {
    parts.push(ebmlEl(ID.CodecPrivate, track.codecPrivate));
  }
  if (track.trackType === 1) {
    parts.push(
      ebmlMaster(
        ID.Video,
        ebmlUint(ID.PixelWidth, track.width || 1280),
        ebmlUint(ID.PixelHeight, track.height || 720)
      )
    );
  } else if (track.trackType === 2) {
    parts.push(
      ebmlMaster(
        ID.Audio,
        ebmlEl(ID.SamplingFrequency, encodeFloat64(track.sampleRate || 48000)),
        ebmlUint(ID.Channels, track.channels || 2)
      )
    );
  }
  return ebmlMaster(ID.TrackEntry, ...parts);
}

function buildSimpleBlockPayload(trackNumber, relTimeMs, isKeyframe, data) {
  const hdr = new Uint8Array(4);
  hdr[0] = 0x80 | (trackNumber & 0x7f);
  new DataView(hdr.buffer).setInt16(1, relTimeMs, false);
  hdr[3] = isKeyframe ? 0x80 : 0x00;
  return concatBytes([hdr, data]);
}

/**
 * Mux video, optional audio, and optional subtitle text into Matroska (.mkv) or WebM (.webm).
 * @param {{ videoBuf?: Uint8Array, audioBuf?: Uint8Array, subtitleText?: string, subtitleLang?: string, docType?: 'matroska'|'webm' }} opts
 * @returns {Uint8Array}
 */
export function muxToMatroska({
  videoBuf = null,
  audioBuf = null,
  subtitleText = null,
  subtitleLang = 'eng',
  docType = 'matroska'
}) {
  const tracks = [];
  const allFrames = [];
  let nextTrackNum = 1;

  const ingestBuffer = (buf) => {
    const kind = detectContainerMagic(buf);
    const parsed = kind === 'ebml' ? parseEbmlStream(buf) : extractMp4FramesForMkv(buf);
    const mapId = new Map();
    for (const t of parsed.tracks) {
      const assigned = nextTrackNum++;
      mapId.set(t.trackNumber, assigned);
      tracks.push({ ...t, trackNumber: assigned });
    }
    for (const f of parsed.frames) {
      const mapped = mapId.get(f.trackNumber);
      if (mapped) {
        allFrames.push({ ...f, trackNumber: mapped, isSubtitle: false });
      }
    }
  };

  if (videoBuf) ingestBuffer(videoBuf);
  if (audioBuf) ingestBuffer(audioBuf);

  if (subtitleText && docType === 'matroska') {
    const cues = parseSubtitleCues(subtitleText);
    if (cues.length > 0) {
      const subTrackNum = nextTrackNum++;
      tracks.push({
        trackNumber: subTrackNum,
        trackType: 0x11,
        codecId: 'S_TEXT/UTF8',
        codecPrivate: null,
        lang: subtitleLang || 'eng'
      });
      for (const c of cues) {
        allFrames.push({
          trackNumber: subTrackNum,
          timeMs: c.startMs,
          durationMs: Math.max(200, c.endMs - c.startMs),
          isKeyframe: true,
          isSubtitle: true,
          data: TEXT_ENCODER.encode(c.text)
        });
      }
    }
  }

  if (tracks.length === 0) {
    throw new Error('No tracks available for Matroska/WebM muxing');
  }

  allFrames.sort((a, b) => a.timeMs - b.timeMs);
  const maxTimeMs = allFrames.length > 0 ? allFrames[allFrames.length - 1].timeMs : 0;

  const ebmlHeader = ebmlMaster(
    ID.EBML,
    ebmlUint(ID.EBMLVersion, 1),
    ebmlUint(ID.EBMLReadVersion, 1),
    ebmlUint(ID.EBMLMaxIDLength, 4),
    ebmlUint(ID.EBMLMaxSizeLength, 8),
    ebmlStr(ID.DocType, docType),
    ebmlUint(ID.DocTypeVersion, 4),
    ebmlUint(ID.DocTypeReadVersion, 2)
  );

  const infoEl = ebmlMaster(
    ID.Info,
    ebmlUint(ID.TimecodeScale, 1000000),
    ebmlStr(ID.MuxingApp, 'StreamForge-JS'),
    ebmlStr(ID.WritingApp, 'StreamForge-Extension'),
    ebmlEl(ID.Duration, encodeFloat64(maxTimeMs))
  );

  const tracksEl = ebmlMaster(ID.Tracks, ...tracks.map(buildTrackEntry));

  // Group frames into 2000ms Clusters (ensuring relative timecode fits comfortably in int16 [-32768..32767])
  const clusters = [];
  let idx = 0;
  while (idx < allFrames.length) {
    const clusterStart = Math.max(0, allFrames[idx].timeMs);
    const clusterBlocks = [ebmlUint(ID.Timecode, clusterStart)];
    while (idx < allFrames.length) {
      const f = allFrames[idx];
      const rel = f.timeMs - clusterStart;
      if (rel > 2000 && f.isKeyframe && !f.isSubtitle) break;
      if (rel > 25000) break;

      if (f.isSubtitle) {
        const blk = ebmlEl(ID.Block, buildSimpleBlockPayload(f.trackNumber, rel, false, f.data));
        const dur = ebmlUint(ID.BlockDuration, f.durationMs || 1000);
        clusterBlocks.push(ebmlMaster(ID.BlockGroup, blk, dur));
      } else {
        clusterBlocks.push(
          ebmlEl(ID.SimpleBlock, buildSimpleBlockPayload(f.trackNumber, rel, f.isKeyframe, f.data))
        );
      }
      idx++;
    }
    clusters.push(ebmlMaster(ID.Cluster, ...clusterBlocks));
  }

  const segment = ebmlMaster(ID.Segment, infoEl, tracksEl, ...clusters);
  return concatBytes([ebmlHeader, segment]);
}
