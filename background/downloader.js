/**
 * Download queue manager, concurrent segment/chunk fetcher, AES-128 HLS decryptor,
 * and in-browser MP4 / TS / MKV / WebM muxing pipeline.
 */

import { DOWNLOAD_STATUS, STREAM_KIND } from '../lib/constants.js';
import { parseDashManifest } from '../lib/dash-parser.js';
import { parseHlsPlaylist, pickPreferredRendition } from '../lib/hls-parser.js';
import { detectContainerMagic, muxToMatroska } from '../lib/mkv-muxer.js';
import { concatBytes, mergeMp4Tracks, remuxAudioToM4a } from '../lib/mp4-muxer.js';
import { buildDownloadFilename } from '../lib/smart-naming.js';
import { toSrt } from '../lib/subtitles.js';
import { remuxTsToMp4 } from '../lib/ts-remuxer.js';

export class DownloadManager {
  constructor({ getSettings, onQueueChanged }) {
    this.getSettings = getSettings;
    this.onQueueChanged = onQueueChanged;
    this.jobs = []; // ordered newest-first or FIFO
    this.controllers = new Map(); // jobId -> AbortController
    this.activeCount = 0;
    this.blobUrls = new Map(); // downloadId -> blobUrl

    if (typeof browser !== 'undefined' && browser.downloads?.onChanged) {
      browser.downloads.onChanged.addListener((delta) => {
        if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
          const bUrl = this.blobUrls.get(delta.id);
          if (bUrl) {
            setTimeout(() => URL.revokeObjectURL(bUrl), 5000);
            this.blobUrls.delete(delta.id);
          }
        }
      });
    }
  }

  getQueueSnapshot() {
    return this.jobs.map((j) => ({ ...j }));
  }

  enqueue(request) {
    const settings = this.getSettings();
    const {
      stream,
      variantUrl = null,
      audioUrl = null,
      subtitleUrl = null,
      container = settings.preferredContainer || 'auto',
      customName = '',
      useCompanion = false
    } = request;

    const targetExt = this.resolveOutputExtension(stream, container);
    const filename = buildDownloadFilename({
      customName,
      template: settings.smartNamingTemplate,
      subfolderTemplate: settings.subfolderTemplate,
      ext: targetExt,
      meta: {
        title: stream.title,
        height: stream.height,
        width: stream.width,
        fps: stream.fps,
        codec: stream.codecs,
        qualityLabel: stream.qualityLabel,
        pageUrl: stream.pageUrl,
        url: stream.url,
        protocol: stream.protocol,
        isAudioOnly: container === 'm4a' || container === 'mp3' || stream.isAudioOnly
      }
    });

    const job = {
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: stream.title || 'video',
      filename,
      qualityLabel: stream.qualityLabel || 'auto',
      protocol: stream.protocol || stream.kind,
      container,
      status: DOWNLOAD_STATUS.QUEUED,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: stream.sizeBytes || 0,
      segmentsDone: 0,
      segmentsTotal: 0,
      speedBps: 0,
      error: null,
      downloadId: null,
      createdAt: Date.now(),
      _request: { stream, variantUrl, audioUrl, subtitleUrl, container, customName, useCompanion, targetExt }
    };

    this.jobs.unshift(job);
    this.notify();
    this.pumpQueue();
    return job;
  }

  resolveOutputExtension(stream, container) {
    if (container && container !== 'auto') return container;
    if (stream.isSubtitle) return stream.ext || 'vtt';
    if (stream.isAudioOnly) return stream.ext || 'm4a';
    if (stream.kind === STREAM_KIND.HLS || stream.kind === STREAM_KIND.DASH) return 'mp4';
    return stream.ext || 'mp4';
  }

  cancel(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    const ctrl = this.controllers.get(jobId);
    if (ctrl) ctrl.abort();
    if (job.status === DOWNLOAD_STATUS.QUEUED || job.status === DOWNLOAD_STATUS.DOWNLOADING || job.status === DOWNLOAD_STATUS.MUXING) {
      job.status = DOWNLOAD_STATUS.CANCELED;
      this.notify();
    }
  }

  retry(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    job.status = DOWNLOAD_STATUS.QUEUED;
    job.progress = 0;
    job.downloadedBytes = 0;
    job.segmentsDone = 0;
    job.error = null;
    this.notify();
    this.pumpQueue();
  }

  removeJob(jobId) {
    this.cancel(jobId);
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
    this.notify();
  }

  clearCompleted() {
    this.jobs = this.jobs.filter(
      (j) => j.status === DOWNLOAD_STATUS.QUEUED || j.status === DOWNLOAD_STATUS.DOWNLOADING || j.status === DOWNLOAD_STATUS.MUXING || j.status === DOWNLOAD_STATUS.SAVING
    );
    this.notify();
  }

  notify() {
    this.onQueueChanged?.(this.getQueueSnapshot());
  }

  pumpQueue() {
    const maxConcurrent = Math.max(1, Number(this.getSettings().maxConcurrentDownloads) || 2);
    while (this.activeCount < maxConcurrent) {
      const next = [...this.jobs].reverse().find((j) => j.status === DOWNLOAD_STATUS.QUEUED);
      if (!next) break;
      this.runJob(next);
    }
  }

  async runJob(job) {
    this.activeCount++;
    const ctrl = new AbortController();
    this.controllers.set(job.id, ctrl);
    const startTime = Date.now();

    const updateProgress = (patch) => {
      Object.assign(job, patch);
      const elapsedSec = Math.max(0.2, (Date.now() - startTime) / 1000);
      job.speedBps = Math.round(job.downloadedBytes / elapsedSec);
      this.notify();
    };

    try {
      const { stream, variantUrl, audioUrl, subtitleUrl, container, useCompanion } = job._request;
      const settings = this.getSettings();

      if (stream.drmProtected) {
        throw new Error(`Поток защищён DRM (${stream.drmSystem || 'DRM'}). Обход DRM не поддерживается.`);
      }

      const mode = settings.backendMode || 'server';
      const isYoutubeOrAdaptive =
        (stream.pageUrl || stream.url || '').includes('youtube.com') ||
        stream.kind === STREAM_KIND.ADAPTIVE_PAIR ||
        stream.isSabrOnly ||
        stream.missingAudio;

      if (!stream.isSubtitle && (mode === 'server' || (mode === 'auto' && (settings.serverUrl || settings.fallbackServerUrls?.length) && isYoutubeOrAdaptive))) {
        const activeServerUrl = await this.resolveActiveServerUrl(settings);
        if (activeServerUrl) {
          await this.runServerDownload(job, stream, settings, activeServerUrl, container, ctrl.signal, updateProgress);
          job.status = DOWNLOAD_STATUS.COMPLETED;
          job.progress = 100;
          this.notify();
          return;
        }
        if (mode === 'server') {
          throw new Error(`Сервер ${settings.serverUrl} недоступен`);
        }
      }

      if (mode === 'companion' || useCompanion || stream.isSabrOnly) {
        await this.runCompanionDownload(job, stream, settings);
        job.status = DOWNLOAD_STATUS.COMPLETED;
        job.progress = 100;
        this.notify();
        return;
      }

      updateProgress({ status: DOWNLOAD_STATUS.DOWNLOADING });

      let finalBytes = null;
      let finalExt = job._request.targetExt;

      if (stream.kind === STREAM_KIND.DIRECT || stream.kind === STREAM_KIND.AUDIO || stream.kind === STREAM_KIND.SUBTITLE) {
        const res = await this.handleDirectDownload(job, stream, container, subtitleUrl, ctrl.signal, updateProgress);
        if (res.handedOffToBrowser) {
          job.status = DOWNLOAD_STATUS.COMPLETED;
          job.progress = 100;
          this.notify();
          return;
        }
        finalBytes = res.bytes;
        finalExt = res.ext;
      } else if (stream.kind === STREAM_KIND.HLS) {
        const res = await this.handleHlsDownload(job, stream, { variantUrl, audioUrl, subtitleUrl, container }, ctrl.signal, updateProgress);
        finalBytes = res.bytes;
        finalExt = res.ext;
      } else if (stream.kind === STREAM_KIND.DASH) {
        const res = await this.handleDashDownload(job, stream, { variantUrl, audioUrl, subtitleUrl, container }, ctrl.signal, updateProgress);
        finalBytes = res.bytes;
        finalExt = res.ext;
      } else if (stream.kind === STREAM_KIND.ADAPTIVE_PAIR) {
        const res = await this.handleAdaptivePairDownload(job, stream, { audioUrl, subtitleUrl, container }, ctrl.signal, updateProgress);
        finalBytes = res.bytes;
        finalExt = res.ext;
      }

      if (ctrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      // Recompute extension if container=auto resolved to mkv/webm/m4a
      const finalFilename = job.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${finalExt}`);
      job.filename = finalFilename;
      updateProgress({ status: DOWNLOAD_STATUS.SAVING, progress: 98 });

      const mime = getMimeForExt(finalExt);
      const blob = new Blob([finalBytes], { type: mime });
      const blobUrl = URL.createObjectURL(blob);

      const downloadId = await browser.downloads.download({
        url: blobUrl,
        filename: finalFilename,
        saveAs: false,
        conflictAction: 'uniquify'
      });

      this.blobUrls.set(downloadId, blobUrl);
      job.downloadId = downloadId;
      job.status = DOWNLOAD_STATUS.COMPLETED;
      job.progress = 100;
      this.notify();
    } catch (err) {
      if (err.name === 'AbortError' || job.status === DOWNLOAD_STATUS.CANCELED) {
        job.status = DOWNLOAD_STATUS.CANCELED;
      } else {
        job.status = DOWNLOAD_STATUS.FAILED;
        job.error = err.message || String(err);
      }
      this.notify();
    } finally {
      this.controllers.delete(job.id);
      this.activeCount--;
      this.pumpQueue();
    }
  }

  async handleDirectDownload(job, stream, container, subtitleUrl, signal, updateProgress) {
    // Hand off huge progressive direct files (>400MB) directly to Firefox native downloader
    if (!stream.isSubtitle && container === 'auto' && stream.sizeBytes > 400 * 1024 * 1024 && !stream.url.includes('googlevideo.com')) {
      const downloadId = await browser.downloads.download({
        url: stream.url,
        filename: job.filename,
        saveAs: false,
        conflictAction: 'uniquify'
      });
      job.downloadId = downloadId;
      return { handedOffToBrowser: true };
    }

    const bytes = await this.fetchBytesWithProgress(stream.url, stream.sizeBytes, signal, (loaded, total) => {
      updateProgress({
        downloadedBytes: loaded,
        totalBytes: total || loaded,
        progress: total ? Math.min(95, Math.round((loaded / total) * 95)) : 50
      });
    });

    if (stream.isSubtitle) {
      const text = new TextDecoder('utf-8').decode(bytes);
      if (container === 'srt' || job.filename.endsWith('.srt')) {
        return { bytes: new TextEncoder().encode(toSrt(text)), ext: 'srt' };
      }
      return { bytes, ext: stream.ext || 'vtt' };
    }

    if (container === 'mkv') {
      updateProgress({ status: DOWNLOAD_STATUS.MUXING, progress: 92 });
      const subText = subtitleUrl ? await this.fetchText(subtitleUrl, signal).catch(() => null) : null;
      return { bytes: muxToMatroska({ videoBuf: bytes, subtitleText: subText, docType: 'matroska' }), ext: 'mkv' };
    }

    return { bytes, ext: stream.ext || 'mp4' };
  }

  async handleHlsDownload(job, stream, opts, signal, updateProgress) {
    const settings = this.getSettings();
    const manifestText = await this.fetchText(stream.url, signal);
    let parsed = parseHlsPlaylist(manifestText, stream.url);

    let selectedAudioTrack = null;
    let selectedSubTrack = null;

    if (parsed.type === 'master') {
      if (parsed.drmProtected) throw new Error(`DRM защита (${parsed.drmSystem})`);
      const variant = opts.variantUrl
        ? parsed.variants.find((v) => v.url === opts.variantUrl) || parsed.variants[0]
        : this.pickVariantByPreference(parsed.variants, settings.preferredQuality);
      if (!variant) throw new Error('Не найден видеопоток в HLS плейлисте');

      if (variant.audioGroup) {
        const groupAudios = parsed.audioTracks.filter((a) => a.groupId === variant.audioGroup);
        selectedAudioTrack = opts.audioUrl
          ? groupAudios.find((a) => a.url === opts.audioUrl)
          : pickPreferredRendition(groupAudios, settings.preferredAudioLang);
      } else if (parsed.audioTracks.length > 0) {
        selectedAudioTrack = opts.audioUrl
          ? parsed.audioTracks.find((a) => a.url === opts.audioUrl)
          : pickPreferredRendition(parsed.audioTracks, settings.preferredAudioLang);
      }

      if (opts.subtitleUrl) {
        selectedSubTrack = { url: opts.subtitleUrl };
      } else if (parsed.subtitleTracks.length > 0 && opts.container === 'mkv') {
        selectedSubTrack = pickPreferredRendition(parsed.subtitleTracks, settings.preferredSubLang);
      }

      const mediaText = await this.fetchText(variant.url, signal);
      parsed = parseHlsPlaylist(mediaText, variant.url);
    }

    if (parsed.drmProtected) throw new Error(`DRM защита (${parsed.drmSystem})`);

    const audioPlaylist = selectedAudioTrack
      ? parseHlsPlaylist(await this.fetchText(selectedAudioTrack.url, signal), selectedAudioTrack.url)
      : null;

    const totalSegs = parsed.segments.length + (audioPlaylist ? audioPlaylist.segments.length : 0);
    updateProgress({ segmentsTotal: totalSegs, segmentsDone: 0 });

    const audioOnly = opts.container === 'm4a' || opts.container === 'mp3';
    const videoBytes = audioOnly && audioPlaylist
      ? null
      : await this.downloadHlsSegments(parsed, signal, (bytesDelta) => {
          job.segmentsDone++;
          job.downloadedBytes += bytesDelta;
          job.progress = Math.min(88, Math.round((job.segmentsDone / Math.max(1, totalSegs)) * 88));
          updateProgress({});
        });

    const audioBytes = audioPlaylist
      ? await this.downloadHlsSegments(audioPlaylist, signal, (bytesDelta) => {
          job.segmentsDone++;
          job.downloadedBytes += bytesDelta;
          job.progress = Math.min(88, Math.round((job.segmentsDone / Math.max(1, totalSegs)) * 88));
          updateProgress({});
        })
      : null;

    const subText = (opts.subtitleUrl || selectedSubTrack?.url)
      ? await this.fetchText(opts.subtitleUrl || selectedSubTrack.url, signal).catch(() => null)
      : null;

    updateProgress({ status: DOWNLOAD_STATUS.MUXING, progress: 92 });

    if (audioOnly) {
      if (audioBytes) return { bytes: remuxAudioToM4a(audioBytes), ext: 'm4a' };
      return { bytes: remuxTsToMp4(videoBytes, { audioOnly: true }), ext: 'm4a' };
    }

    if (parsed.isFmp4) {
      const normalizedAudio = audioBytes && audioPlaylist && !audioPlaylist.isFmp4
        ? remuxTsToMp4(audioBytes, { audioOnly: true })
        : audioBytes;
      if (opts.container === 'mkv') {
        return {
          bytes: muxToMatroska({ videoBuf: videoBytes, audioBuf: normalizedAudio, subtitleText: subText }),
          ext: 'mkv'
        };
      }
      return { bytes: mergeMp4Tracks(videoBytes, normalizedAudio), ext: 'mp4' };
    }

    // MPEG-TS segments
    if (opts.container === 'ts') {
      return { bytes: videoBytes, ext: 'ts' };
    }

    const remuxedMp4 = remuxTsToMp4(videoBytes);
    const normalizedAudio = audioBytes
      ? (audioBytes[0] === 0x47 || (audioPlaylist && !audioPlaylist.isFmp4)
          ? remuxTsToMp4(audioBytes, { audioOnly: true })
          : audioBytes)
      : null;
    const finalMp4 = normalizedAudio ? mergeMp4Tracks(remuxedMp4, normalizedAudio) : remuxedMp4;

    if (opts.container === 'mkv') {
      return {
        bytes: muxToMatroska({ videoBuf: finalMp4, subtitleText: subText }),
        ext: 'mkv'
      };
    }

    return { bytes: finalMp4, ext: 'mp4' };
  }

  async handleDashDownload(job, stream, opts, signal, updateProgress) {
    const settings = this.getSettings();
    const xml = await this.fetchText(stream.url, signal);
    const mpd = parseDashManifest(xml, stream.url);

    if (mpd.drmProtected) throw new Error(`DRM защита (${mpd.drmSystem})`);

    const vTrack = opts.variantUrl
      ? mpd.videoTracks.find((t) => t.id === opts.variantUrl || t.qualityLabel === opts.variantUrl) || mpd.videoTracks[0]
      : this.pickVariantByPreference(mpd.videoTracks, settings.preferredQuality);

    const aTrack = opts.audioUrl
      ? mpd.audioTracks.find((t) => t.id === opts.audioUrl || t.lang === opts.audioUrl)
      : pickPreferredRendition(mpd.audioTracks.map((t) => ({ ...t, language: t.lang })), settings.preferredAudioLang);

    const audioOnly = opts.container === 'm4a' || opts.container === 'mp3';
    if (!audioOnly && !vTrack) throw new Error('Не найден видеопоток в DASH MPD');

    const vSegCount = !audioOnly && vTrack ? vTrack.segments.length + (vTrack.initUrl ? 1 : 0) : 0;
    const aSegCount = aTrack ? aTrack.segments.length + (aTrack.initUrl ? 1 : 0) : 0;
    const totalSegs = vSegCount + aSegCount;
    updateProgress({ segmentsTotal: totalSegs, segmentsDone: 0 });

    const downloadTrack = async (track) => {
      const parts = [];
      if (track.initUrl) {
        const initB = await this.fetchBytes(track.initUrl, signal);
        parts.push(initB);
        job.segmentsDone++;
        job.downloadedBytes += initB.byteLength;
        job.progress = Math.min(88, Math.round((job.segmentsDone / Math.max(1, totalSegs)) * 88));
        updateProgress({});
      }
      const segBytes = await this.fetchPool(
        track.segments,
        settings.maxSegmentConcurrency,
        signal,
        async (seg) => {
          const b = await this.fetchBytes(seg.url, signal);
          job.segmentsDone++;
          job.downloadedBytes += b.byteLength;
          job.progress = Math.min(88, Math.round((job.segmentsDone / Math.max(1, totalSegs)) * 88));
          updateProgress({});
          return b;
        }
      );
      parts.push(...segBytes);
      return concatBytes(parts);
    };

    const [videoBuf, audioBuf] = await Promise.all([
      !audioOnly && vTrack ? downloadTrack(vTrack) : Promise.resolve(null),
      aTrack ? downloadTrack(aTrack) : Promise.resolve(null)
    ]);

    const subText = opts.subtitleUrl ? await this.fetchText(opts.subtitleUrl, signal).catch(() => null) : null;
    updateProgress({ status: DOWNLOAD_STATUS.MUXING, progress: 92 });

    return this.muxVideoAndAudio(videoBuf, audioBuf, subText, opts.container);
  }

  async handleAdaptivePairDownload(job, stream, opts, signal, updateProgress) {
    const audioUrl = opts.audioUrl || stream.audioUrl;
    const audioOnly = opts.container === 'm4a' || opts.container === 'mp3';

    if (!audioOnly && !audioUrl) {
      throw new Error('Аудиодорожка ещё не перехвачена. Проиграйте видео 1–2 сек со звуком, нажмите ↻ и повторите.');
    }

    const vSize = audioOnly ? 0 : (stream.videoSizeBytes || stream.sizeBytes || 0);
    const aSize = stream.audioSizeBytes || 0;
    const totalExpected = vSize + aSize;
    let vLoaded = 0;
    let aLoaded = 0;

    const refresh = () => {
      const loaded = vLoaded + aLoaded;
      updateProgress({
        downloadedBytes: loaded,
        totalBytes: totalExpected || loaded,
        progress: totalExpected ? Math.min(88, Math.round((loaded / totalExpected) * 88)) : 45
      });
    };

    const [videoBuf, audioBuf] = await Promise.all([
      !audioOnly
        ? this.fetchBytesWithProgress(stream.url, vSize, signal, (l) => { vLoaded = l; refresh(); })
        : Promise.resolve(null),
      audioUrl
        ? this.fetchBytesWithProgress(audioUrl, aSize, signal, (l) => { aLoaded = l; refresh(); })
        : Promise.resolve(null)
    ]);

    if (audioUrl && (!audioBuf || audioBuf.byteLength === 0)) {
      throw new Error('Аудиодорожка вернула пустой ответ от сервера');
    }

    const subText = opts.subtitleUrl ? await this.fetchText(opts.subtitleUrl, signal).catch(() => null) : null;
    updateProgress({ status: DOWNLOAD_STATUS.MUXING, progress: 92 });

    return this.muxVideoAndAudio(videoBuf, audioBuf, subText, opts.container);
  }

  muxVideoAndAudio(videoBuf, audioBuf, subText, container) {
    if (container === 'm4a' || container === 'mp3') {
      const src = audioBuf || videoBuf;
      if (detectContainerMagic(src) === 'ebml') {
        return { bytes: muxToMatroska({ audioBuf: src, docType: 'webm' }), ext: 'webm' };
      }
      return { bytes: remuxAudioToM4a(src), ext: 'm4a' };
    }

    if (!videoBuf && audioBuf) {
      const magic = detectContainerMagic(audioBuf);
      return { bytes: audioBuf, ext: magic === 'ebml' ? 'webm' : 'm4a' };
    }

    const vMagic = detectContainerMagic(videoBuf);
    const aMagic = audioBuf ? detectContainerMagic(audioBuf) : vMagic;

    if (container === 'mkv' || subText) {
      return {
        bytes: muxToMatroska({ videoBuf, audioBuf, subtitleText: subText, docType: 'matroska' }),
        ext: 'mkv'
      };
    }

    if (container === 'webm' || (vMagic === 'ebml' && aMagic === 'ebml')) {
      return {
        bytes: muxToMatroska({ videoBuf, audioBuf, docType: 'webm' }),
        ext: 'webm'
      };
    }

    if (vMagic === 'mp4' && (!audioBuf || aMagic === 'mp4')) {
      return { bytes: mergeMp4Tracks(videoBuf, audioBuf), ext: 'mp4' };
    }

    // Mixed containers (e.g. H.264 MP4 + Opus WebM) -> Matroska MKV handles all codec combinations cleanly
    return {
      bytes: muxToMatroska({ videoBuf, audioBuf, subtitleText: subText, docType: 'matroska' }),
      ext: 'mkv'
    };
  }

  pickVariantByPreference(variants, preferredQuality = 'max') {
    if (!variants || variants.length === 0) return null;
    const sorted = [...variants].sort((a, b) => (b.height - a.height) || ((b.bandwidth || 0) - (a.bandwidth || 0)));
    if (preferredQuality === 'max') return sorted[0];
    const targetH = Number(preferredQuality);
    if (!Number.isFinite(targetH)) return sorted[0];
    return sorted.find((v) => (v.height || 0) <= targetH) || sorted[sorted.length - 1];
  }

  async downloadHlsSegments(playlist, signal, onSegDone) {
    const settings = this.getSettings();
    const keyCache = new Map();
    const parts = [];

    if (playlist.initSegment) {
      const initBytes = await this.fetchSegment(playlist.initSegment, signal);
      parts.push(initBytes);
    }

    const segResults = await this.fetchPool(
      playlist.segments,
      settings.maxSegmentConcurrency,
      signal,
      async (seg) => {
        let data = await this.fetchSegment(seg, signal);
        if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
          let cryptoKey = keyCache.get(seg.key.uri);
          if (!cryptoKey) {
            const rawKey = await this.fetchBytes(seg.key.uri, signal);
            cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
            keyCache.set(seg.key.uri, cryptoKey);
          }
          const dec = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: seg.key.ivBytes }, cryptoKey, data);
          data = new Uint8Array(dec);
        }
        onSegDone(data.byteLength);
        return data;
      }
    );

    parts.push(...segResults);
    return concatBytes(parts);
  }

  async fetchSegment(seg, signal) {
    const headers = {};
    if (seg.byteRange) {
      const end = seg.byteRange.offset + seg.byteRange.length - 1;
      headers.Range = `bytes=${seg.byteRange.offset}-${end}`;
    }
    const res = await fetch(seg.url, { credentials: 'include', headers, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} при скачивании сегмента`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async fetchPool(items, concurrency, signal, workerFn) {
    const results = new Array(items.length);
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIdx < items.length) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const idx = nextIdx++;
        results[idx] = await workerFn(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async fetchText(url, signal) {
    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  async fetchBytes(url, signal, redirectsLeft = 3) {
    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.startsWith('text/plain') && redirectsLeft > 0) {
      const txt = (await res.text()).trim();
      if (txt.startsWith('https://')) {
        return this.fetchBytes(txt, signal, redirectsLeft - 1);
      }
      return new TextEncoder().encode(txt);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async fetchBytesWithProgress(url, knownSize, signal, onProgress) {
    // Chunked range fetch for googlevideo.com/videoplayback to avoid single-request throttling
    if (url.includes('googlevideo.com/videoplayback') && knownSize > 2 * 1024 * 1024) {
      const chunkSize = 2 * 1024 * 1024;
      const chunks = [];
      let offset = 0;
      while (offset < knownSize) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const end = Math.min(knownSize - 1, offset + chunkSize - 1);
        const u = new URL(url);
        u.searchParams.set('range', `${offset}-${end}`);
        const buf = await this.fetchBytes(u.toString(), signal);
        chunks.push(buf);
        offset += buf.byteLength;
        onProgress(offset, knownSize);
        if (buf.byteLength === 0) break;
      }
      return concatBytes(chunks);
    }

    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.startsWith('text/plain')) {
      const txt = (await res.text()).trim();
      if (txt.startsWith('https://')) {
        return this.fetchBytesWithProgress(txt, knownSize, signal, onProgress);
      }
    }
    const total = Number(res.headers.get('content-length')) || knownSize || 0;
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      onProgress(buf.byteLength, buf.byteLength);
      return buf;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    return concatBytes(chunks);
  }

  async resolveActiveServerUrl(settings) {
    const candidates = [
      settings.serverUrl,
      ...(settings.fallbackServerUrls || [])
    ].filter(Boolean);
    for (const url of candidates) {
      if (await this.checkServerHealth(url)) return url;
    }
    return null;
  }

  async checkServerHealth(serverUrl) {
    if (!serverUrl) return false;
    const base = serverUrl.replace(/\/+$/, '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    try {
      const res = await fetch(`${base}/health`, { signal: ctrl.signal });
      if (!res.ok) return false;
      const data = await res.json();
      return Boolean(data?.ok && data?.ytDlp);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async runServerDownload(job, stream, settings, serverUrl, container, signal, updateProgress) {
    const base = serverUrl.replace(/\/+$/, '');
    const pageUrl = stream.pageUrl || stream.url;
    const targetHeight = stream.height ? String(stream.height) : (settings.preferredQuality || 'max');
    const resolvedContainer = container === 'auto' ? 'mp4' : container;
    const finalFilename = job.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${resolvedContainer}`);
    job.filename = finalFilename;

    updateProgress({ status: DOWNLOAD_STATUS.DOWNLOADING, progress: 2, detail: 'Запуск на сервере...' });

    const startRes = await fetch(`${base}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: pageUrl,
        quality: targetHeight,
        container: resolvedContainer,
        filename: finalFilename.split('/').pop() || 'video.mp4'
      }),
      signal
    });

    if (!startRes.ok) {
      throw new Error(`Ошибка запуска на сервере HTTP ${startRes.status}`);
    }
    const startData = await startRes.json();
    if (!startData?.ok || !startData?.jobId) {
      throw new Error(startData?.error || 'Сервер не вернул jobId');
    }

    const serverJobId = startData.jobId;
    let readyInfo = null;

    while (true) {
      if (signal.aborted) {
        fetch(`${base}/file/${serverJobId}`, { method: 'DELETE' }).catch(() => {});
        throw new DOMException('Aborted', 'AbortError');
      }
      await new Promise((r) => setTimeout(r, 750));

      const stRes = await fetch(`${base}/status/${serverJobId}`, { signal });
      if (!stRes.ok) throw new Error(`Ошибка статуса сервера HTTP ${stRes.status}`);
      const st = await stRes.json();

      if (st.status === 'error') {
        throw new Error(st.error || 'Ошибка обработки на сервере');
      }

      if (st.status === 'ready') {
        readyInfo = st;
        break;
      }

      const scaled = Math.max(3, Math.min(72, Math.round((Number(st.progress) || 0) * 0.72)));
      updateProgress({
        status: st.status === 'muxing' ? DOWNLOAD_STATUS.MUXING : DOWNLOAD_STATUS.DOWNLOADING,
        progress: scaled,
        detail: [st.detail, st.speed].filter(Boolean).join(' • ')
      });
    }

    const fileUrl = `${base}/file/${serverJobId}`;
    const total = Number(readyInfo?.filesize) || 0;

    // For large >550MB files, stream directly via Firefox Download Manager to avoid high RAM use
    if (total > 550 * 1024 * 1024) {
      updateProgress({ status: DOWNLOAD_STATUS.SAVING, progress: 95, detail: 'Передача в Firefox...' });
      const downloadId = await browser.downloads.download({
        url: fileUrl,
        filename: finalFilename,
        saveAs: false,
        conflictAction: 'uniquify'
      });
      job.downloadId = downloadId;
      return;
    }

    updateProgress({ status: DOWNLOAD_STATUS.DOWNLOADING, progress: 74, detail: 'Передача файла с сервера...' });
    const fileRes = await fetch(fileUrl, { signal });
    if (!fileRes.ok) throw new Error(`Ошибка скачивания файла HTTP ${fileRes.status}`);

    const reader = fileRes.body?.getReader();
    let bytes;
    if (!reader) {
      bytes = new Uint8Array(await fileRes.arrayBuffer());
    } else {
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        updateProgress({
          status: DOWNLOAD_STATUS.DOWNLOADING,
          downloadedBytes: loaded,
          totalBytes: total || loaded,
          progress: total ? Math.min(97, 74 + Math.round((loaded / total) * 23)) : 85,
          detail: 'Получение готового файла...'
        });
      }
      bytes = concatBytes(chunks);
    }

    fetch(`${base}/file/${serverJobId}`, { method: 'DELETE' }).catch(() => {});

    updateProgress({ status: DOWNLOAD_STATUS.SAVING, progress: 98, detail: 'Сохранение на диск...' });
    const blob = new Blob([bytes], { type: getMimeForExt(resolvedContainer) });
    const blobUrl = URL.createObjectURL(blob);
    const downloadId = await browser.downloads.download({
      url: blobUrl,
      filename: finalFilename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    this.blobUrls.set(downloadId, blobUrl);
    job.downloadId = downloadId;
  }

  async runCompanionDownload(job, stream, settings) {
    if (!browser.runtime.sendNativeMessage) {
      throw new Error('Native Messaging не разрешён. Разрешите nativeMessaging в настройках.');
    }
    const resp = await browser.runtime.sendNativeMessage(settings.companionHostName || 'streamforge_companion', {
      action: 'download',
      pageUrl: stream.pageUrl || stream.url,
      url: stream.url,
      quality: settings.preferredQuality || 'max',
      container: job._request.container,
      filename: job.filename
    });
    if (!resp || !resp.ok) {
      throw new Error(resp?.error || 'Companion App не ответил. Установите optional companion из папки companion/.');
    }
  }
}

function getMimeForExt(ext) {
  switch (ext) {
    case 'mp4': return 'video/mp4';
    case 'mkv': return 'video/x-matroska';
    case 'webm': return 'video/webm';
    case 'm4a': return 'audio/mp4';
    case 'mp3': return 'audio/mpeg';
    case 'ts': return 'video/mp2t';
    case 'vtt': return 'text/vtt';
    case 'srt': return 'application/x-subrip';
    default: return 'application/octet-stream';
  }
}
