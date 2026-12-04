import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFragmentFromSamples,
  makeBox,
  makeDefaultFtyp,
  makeFullBox,
  mergeMp4Tracks,
  parseBoxes,
  readU32,
  remuxAudioToM4a,
  writeU32
} from '../lib/mp4-muxer.js';
import { demuxMpegTs, remuxTsToMp4 } from '../lib/ts-remuxer.js';
import { muxToMatroska, parseEbmlStream } from '../lib/mkv-muxer.js';

function makeSyntheticFmp4(trackId, handler, timescale, sampleData) {
  const mvhd = new Uint8Array(96);
  writeU32(mvhd, 8, timescale);
  writeU32(mvhd, 12, 1000);
  writeU32(mvhd, 92, 2);

  const tkhd = new Uint8Array(84);
  writeU32(tkhd, 8, trackId);
  writeU32(tkhd, 20, 1000);
  if (handler === 'vide') {
    writeU32(tkhd, 76, 1280 << 16);
    writeU32(tkhd, 80, 720 << 16);
  }

  const mdhd = new Uint8Array(20);
  writeU32(mdhd, 8, timescale);
  writeU32(mdhd, 12, 1000);

  const hdlr = new Uint8Array(25);
  hdlr.set(new TextEncoder().encode(handler), 4);

  let sampleEntry;
  if (handler === 'vide') {
    const se = new Uint8Array(78);
    se[24] = 1280 >> 8; se[25] = 1280 & 0xff;
    se[26] = 720 >> 8; se[27] = 720 & 0xff;
    const avcC = makeBox('avcC', new Uint8Array([1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1f, 1, 0, 2, 0x68, 0xce]));
    sampleEntry = makeBox('avc1', se, avcC);
  } else {
    const se = new Uint8Array(28);
    se[16] = 0; se[17] = 2;
    writeU32(se, 24, 48000 << 16);
    const esds = makeFullBox('esds', 0, 0, new Uint8Array([0x05, 0x02, 0x11, 0x90]));
    sampleEntry = makeBox('mp4a', se, esds);
  }

  const stsdCount = new Uint8Array(4);
  writeU32(stsdCount, 0, 1);
  const stbl = makeBox('stbl', makeFullBox('stsd', 0, 0, stsdCount, sampleEntry));
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', makeFullBox('mdhd', 0, 0, mdhd), makeFullBox('hdlr', 0, 0, hdlr), minf);
  const trak = makeBox('trak', makeFullBox('tkhd', 0, 7, tkhd), mdia);

  const trexPayload = new Uint8Array(20);
  writeU32(trexPayload, 0, trackId);
  writeU32(trexPayload, 4, 1);
  const mvex = makeBox('mvex', makeFullBox('trex', 0, 0, trexPayload));

  const moov = makeBox('moov', makeFullBox('mvhd', 0, 0, mvhd), trak, mvex);
  const frag = buildFragmentFromSamples(
    null,
    [{ data: sampleData, size: sampleData.byteLength, duration: 1000, decodeTime: 0, isSync: true }],
    trackId,
    1,
    timescale
  );
  return new Uint8Array([...makeDefaultFtyp(), ...moov, ...frag.bytes]);
}

test('mergeMp4Tracks combines video + audio fMP4 with distinct track IDs and valid trun offsets', () => {
  const v = makeSyntheticFmp4(1, 'vide', 90000, new Uint8Array([0, 0, 0, 4, 0x65, 1, 2, 3]));
  const a = makeSyntheticFmp4(1, 'soun', 48000, new Uint8Array([0x21, 0x10, 0x05, 0x99]));

  const merged = mergeMp4Tracks(v, a);
  const top = parseBoxes(merged);
  assert.equal(top[0].type, 'ftyp');
  assert.equal(top[1].type, 'moov');

  const moovCh = parseBoxes(merged, top[1].dataStart, top[1].dataEnd);
  const traks = moovCh.filter((b) => b.type === 'trak');
  assert.equal(traks.length, 2);

  // Verify track IDs are remapped to 1 and 2 in tkhd
  const tkhd1 = parseBoxes(merged, traks[0].dataStart, traks[0].dataEnd).find((b) => b.type === 'tkhd');
  const tkhd2 = parseBoxes(merged, traks[1].dataStart, traks[1].dataEnd).find((b) => b.type === 'tkhd');
  assert.equal(readU32(merged, tkhd1.dataStart + 12), 1);
  assert.equal(readU32(merged, tkhd2.dataStart + 12), 2);

  // Verify moof/mdat pairs have exact trun data_offset == moof.size + 8 and sequential mfhd sequence_number
  const moofs = top.filter((b) => b.type === 'moof');
  assert.equal(moofs.length, 2);
  moofs.forEach((moof, idx) => {
    const moofCh = parseBoxes(merged, moof.dataStart, moof.dataEnd);
    const mfhd = moofCh.find((b) => b.type === 'mfhd');
    assert.equal(readU32(merged, mfhd.dataStart + 4), idx + 1);

    const traf = moofCh.find((b) => b.type === 'traf');
    const trun = parseBoxes(merged, traf.dataStart, traf.dataEnd).find((b) => b.type === 'trun');
    const dataOffset = readU32(merged, trun.dataStart + 8);
    assert.equal(dataOffset, moof.size + 8);
  });

  // Verify mergeMp4Tracks rejects audio buffer without fragments
  const aNoFrags = a.subarray(0, parseBoxes(a).find((b) => b.type === 'moof').offset);
  assert.throws(() => mergeMp4Tracks(v, aNoFrags), /аудиоданных/i);

  const m4a = remuxAudioToM4a(a);
  const m4aTop = parseBoxes(m4a);
  assert.equal(m4aTop[0].type, 'ftyp');
  assert.equal(m4aTop[1].type, 'moov');
});

test('remuxTsToMp4 demuxes synthetic MPEG-TS (H.264 + AAC) into playable fMP4 and M4A', () => {
  const packets = [];
  const makeTsPacket = (pid, pusi, payload) => {
    const pkt = new Uint8Array(188).fill(0xff);
    pkt[0] = 0x47;
    pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    pkt[3] = 0x10; // payload only
    pkt.set(payload, 4);
    packets.push(pkt);
  };

  // PAT -> PMT PID 0x0100
  makeTsPacket(0x0000, true, new Uint8Array([
    0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, 0x00, 0x00, 0x00, 0x00
  ]));

  // PMT -> H.264 (0x1b) PID 0x0101, AAC (0x0f) PID 0x0102
  makeTsPacket(0x0100, true, new Uint8Array([
    0x00, 0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00,
    0x1b, 0xe1, 0x01, 0xf0, 0x00,
    0x0f, 0xe1, 0x02, 0xf0, 0x00,
    0x00, 0x00, 0x00, 0x00
  ]));

  // PES H.264 with SPS + PPS + IDR slice
  const h264AnnexB = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xf9, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc0, 0xf1, 0x62, 0xe4, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21
  ]);
  const pesVid = new Uint8Array(14 + h264AnnexB.byteLength);
  pesVid.set([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05, 0x21, 0x00, 0x01, 0x00, 0x01], 0);
  pesVid.set(h264AnnexB, 14);
  makeTsPacket(0x0101, true, pesVid);

  // PES AAC ADTS frame (10 bytes total frame: 7 header + 3 payload)
  const adts = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0xaa, 0xbb, 0xcc]);
  const pesAud = new Uint8Array(14 + adts.byteLength);
  pesAud.set([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x80, 0x05, 0x21, 0x00, 0x01, 0x00, 0x01], 0);
  pesAud.set(adts, 14);
  makeTsPacket(0x0102, true, pesAud);

  const tsBuf = new Uint8Array(packets.length * 188);
  packets.forEach((p, idx) => tsBuf.set(p, idx * 188));

  const demuxed = demuxMpegTs(tsBuf);
  assert.equal(demuxed.videoFrames.length, 1);
  assert.equal(demuxed.audioFrames.length, 1);

  const mp4 = remuxTsToMp4(tsBuf);
  const top = parseBoxes(mp4);
  assert.equal(top[0].type, 'ftyp');
  assert.equal(top[1].type, 'moov');
  assert.equal(parseBoxes(mp4, top[1].dataStart, top[1].dataEnd).filter((b) => b.type === 'trak').length, 2);

  const m4a = remuxTsToMp4(tsBuf, { audioOnly: true });
  const m4aMoov = parseBoxes(m4a)[1];
  assert.equal(parseBoxes(m4a, m4aMoov.dataStart, m4aMoov.dataEnd).filter((b) => b.type === 'trak').length, 1);
});

test('muxToMatroska converts fMP4 video + audio + VTT subtitles into a valid 3-track MKV', () => {
  const v = makeSyntheticFmp4(1, 'vide', 90000, new Uint8Array([0, 0, 0, 4, 0x65, 1, 2, 3]));
  const a = makeSyntheticFmp4(1, 'soun', 48000, new Uint8Array([0x21, 0x10, 0x05, 0x99]));
  const vtt = `WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nПривет мир\n`;

  const mkv = muxToMatroska({ videoBuf: v, audioBuf: a, subtitleText: vtt, subtitleLang: 'rus' });
  const parsed = parseEbmlStream(mkv);
  assert.equal(parsed.tracks.length, 3);
  assert.equal(parsed.tracks[0].codecId, 'V_MPEG4/ISO/AVC');
  assert.equal(parsed.tracks[1].codecId, 'A_AAC');
  assert.equal(parsed.tracks[2].codecId, 'S_TEXT/UTF8');
  assert.equal(parsed.frames.length, 3);
});
