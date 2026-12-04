import { DOWNLOAD_STATUS, STREAM_KIND } from '../lib/constants.js';
import { renderSmartName } from '../lib/smart-naming.js';

const pageTitleEl = document.getElementById('pageTitle');
const streamListEl = document.getElementById('streamList');
const btnDownloadMax = document.getElementById('btnDownloadMax');
const queuePreviewEl = document.getElementById('queuePreview');
const queueMiniListEl = document.getElementById('queueMiniList');

let state = { tabId: -1, meta: {}, streams: [], queue: [], settings: {} };

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function loadState() {
  const resp = await browser.runtime.sendMessage({ type: 'GET_TAB_STREAMS' });
  state = resp;
  render();
}

function render() {
  pageTitleEl.textContent = state.meta?.title || 'Текущая вкладка';
  const hasExternalBackend = Boolean(state.settings?.serverUrl && state.settings?.backendMode !== 'browser') || Boolean(state.settings?.useCompanionFallback);
  const downloadable = state.streams.filter((s) => !s.isSubtitle && !s.isAudioOnly && !s.drmProtected && (!s.missingAudio || hasExternalBackend));
  btnDownloadMax.disabled = downloadable.length === 0;

  if (!state.streams || state.streams.length === 0) {
    streamListEl.innerHTML = `<div class="empty">Медиапотоки пока не обнаружены.<br>Запустите воспроизведение видео на странице и нажмите ↻.</div>`;
  } else {
    streamListEl.innerHTML = '';
    for (const s of state.streams) {
      streamListEl.appendChild(renderStreamCard(s));
    }
  }
  renderQueueMini();
}

function renderStreamCard(stream) {
  const card = document.createElement('div');
  card.className = 'stream-card';

  const is4k = (stream.height || 0) >= 2160;
  const qBadgeClass = stream.isSubtitle
    ? 'badge-sub'
    : stream.isAudioOnly
      ? 'badge-audio'
      : is4k
        ? 'badge-4k'
        : 'badge-q';

  const top = document.createElement('div');
  top.className = 'stream-top';

  const badges = document.createElement('div');
  badges.className = 'badges';
  badges.innerHTML = `
    <span class="badge ${qBadgeClass}">${escapeHtml(stream.qualityLabel || 'auto')}</span>
    <span class="badge badge-proto">${escapeHtml(stream.protocol || stream.kind)}</span>
    ${stream.fps ? `<span class="badge">${stream.fps}fps</span>` : ''}
    ${stream.codecs ? `<span class="badge">${escapeHtml(stream.codecs)}</span>` : ''}
    ${stream.missingAudio ? `<span class="badge badge-sabr" title="Аудиодорожка ещё не перехвачена — запустите воспроизведение">🔇 нет звука</span>` : ''}
    ${stream.drmProtected ? `<span class="badge badge-drm">DRM: ${escapeHtml(stream.drmSystem || 'Защита')}</span>` : ''}
    ${stream.isSabrOnly ? `<span class="badge badge-sabr">SABR</span>` : ''}
  `;

  const metaLine = document.createElement('div');
  metaLine.className = 'meta-line';
  const metaParts = [
    formatBytes(stream.sizeBytes),
    formatDuration(stream.duration),
    stream.bitrate ? `${Math.round(stream.bitrate / 1000)} kbps` : '',
    stream.lang ? `(${stream.lang})` : ''
  ].filter(Boolean);
  metaLine.textContent = metaParts.join(' • ');

  top.append(badges, metaLine);
  card.appendChild(top);

  // Variant / Audio / Subtitle / Container controls
  const controls = document.createElement('div');
  controls.className = 'controls-grid';

  let variantSelect = null;
  const variants = stream.variants || stream.videoTracks || [];
  if (variants.length > 0) {
    variantSelect = document.createElement('select');
    for (const v of variants) {
      const opt = document.createElement('option');
      opt.value = v.url || v.id || v.qualityLabel;
      const bw = v.bandwidth ? ` • ${Math.round(v.bandwidth / 1000)}k` : '';
      opt.textContent = `Видео: ${v.qualityLabel}${v.fps ? ` ${v.fps}fps` : ''}${bw}`;
      variantSelect.appendChild(opt);
    }
    controls.appendChild(variantSelect);
  }

  let audioSelect = null;
  const audios = stream.audioTracks || [];
  if (audios.length > 0) {
    audioSelect = document.createElement('select');
    for (const a of audios) {
      const opt = document.createElement('option');
      const val = a.url || a.id || a.lang;
      opt.value = val;
      const label = a.name || a.language || a.lang || a.codecs || 'Аудио';
      const br = a.bitrate || a.bandwidth ? ` (${Math.round((a.bitrate || a.bandwidth) / 1000)}k)` : '';
      opt.textContent = `Звук: ${label}${br}`;
      if (stream.audioUrl && val === stream.audioUrl) {
        opt.selected = true;
      }
      audioSelect.appendChild(opt);
    }
    controls.appendChild(audioSelect);
  }

  let subSelect = null;
  const subs = stream.subtitleTracks || state.meta?.subtitles || [];
  if (!stream.isSubtitle && subs.length > 0) {
    subSelect = document.createElement('select');
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = 'Субтитры: нет';
    subSelect.appendChild(noneOpt);
    for (const sub of subs) {
      const opt = document.createElement('option');
      opt.value = sub.url;
      opt.textContent = `Субтитры: ${sub.name || sub.label || sub.language || sub.lang}`;
      subSelect.appendChild(opt);
    }
    controls.appendChild(subSelect);
  }

  const containerSelect = document.createElement('select');
  const containers = stream.isSubtitle
    ? [['vtt', 'WebVTT (.vtt)'], ['srt', 'SubRip (.srt)']]
    : stream.isAudioOnly
      ? [['auto', 'Формат: Авто'], ['m4a', 'M4A Audio'], ['mp3', 'MP3 / Audio']]
      : [['auto', 'Формат: Авто'], ['mp4', 'MP4 (H.264/AAC)'], ['mkv', 'MKV (универсальный)'], ['webm', 'WebM (VP9/Opus)'], ['m4a', 'Только звук (M4A)']];

  for (const [val, label] of containers) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === state.settings?.preferredContainer) opt.selected = true;
    containerSelect.appendChild(opt);
  }
  controls.appendChild(containerSelect);
  card.appendChild(controls);

  // Filename + Download button
  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const nameInput = document.createElement('input');
  nameInput.className = 'name-input';
  nameInput.value = renderSmartName(state.settings?.smartNamingTemplate, {
    title: stream.title || state.meta?.title,
    height: stream.height,
    width: stream.width,
    fps: stream.fps,
    codec: stream.codecs,
    qualityLabel: stream.qualityLabel,
    pageUrl: stream.pageUrl || state.meta?.pageUrl,
    url: stream.url,
    isAudioOnly: stream.isAudioOnly
  });

  const hasExternalBackend = Boolean(state.settings?.serverUrl && state.settings?.backendMode !== 'browser') || Boolean(state.settings?.useCompanionFallback);
  const btnDl = document.createElement('button');
  btnDl.className = 'btn-primary btn-sm';
  btnDl.textContent = stream.drmProtected ? 'DRM' : (stream.missingAudio && !hasExternalBackend ? '🔇 Нет звука' : '⬇ Скачать');
  btnDl.disabled = Boolean(stream.drmProtected || (stream.missingAudio && !hasExternalBackend));
  if (stream.missingAudio && !hasExternalBackend) {
    btnDl.title = 'Аудиодорожка ещё не поймана: запустите видео со звуком на 1–2 сек и нажмите ↻';
  }
  btnDl.addEventListener('click', async () => {
    await browser.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      payload: {
        stream,
        variantUrl: variantSelect?.value || null,
        audioUrl: audioSelect?.value || null,
        subtitleUrl: subSelect?.value || null,
        container: containerSelect.value,
        customName: nameInput.value,
        useCompanion: Boolean(stream.isSabrOnly && state.settings?.useCompanionFallback)
      }
    });
    btnDl.textContent = '✓ В очереди';
    setTimeout(() => { btnDl.textContent = '⬇ Скачать'; }, 1200);
  });

  const btnCopy = document.createElement('button');
  btnCopy.className = 'btn-ghost';
  btnCopy.title = 'Копировать URL потока';
  btnCopy.textContent = '🔗';
  btnCopy.addEventListener('click', () => {
    navigator.clipboard.writeText(stream.url).catch(() => {});
  });

  actions.append(nameInput, btnDl, btnCopy);
  card.appendChild(actions);

  return card;
}

function renderQueueMini() {
  const active = (state.queue || []).filter(
    (j) =>
      j.status === DOWNLOAD_STATUS.QUEUED ||
      j.status === DOWNLOAD_STATUS.DOWNLOADING ||
      j.status === DOWNLOAD_STATUS.MUXING ||
      j.status === DOWNLOAD_STATUS.SAVING
  );
  if (active.length === 0) {
    queuePreviewEl.classList.add('hidden');
    return;
  }
  queuePreviewEl.classList.remove('hidden');
  queueMiniListEl.innerHTML = '';
  for (const job of active.slice(0, 3)) {
    const el = document.createElement('div');
    el.className = 'mini-job';
    el.innerHTML = `
      <div class="mini-job-row">
        <span class="mini-job-name">${escapeHtml(job.filename)}</span>
        <span>${job.progress}%</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${job.progress}%"></div>
      </div>
    `;
    queueMiniListEl.appendChild(el);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

btnDownloadMax.addEventListener('click', async () => {
  const hasExternalBackend = Boolean(state.settings?.serverUrl && state.settings?.backendMode !== 'browser') || Boolean(state.settings?.useCompanionFallback);
  const best = state.streams.find((s) => !s.isSubtitle && !s.isAudioOnly && !s.drmProtected && (!s.missingAudio || hasExternalBackend));
  if (!best) return;
  await browser.runtime.sendMessage({
    type: 'START_DOWNLOAD',
    payload: {
      stream: best,
      container: state.settings?.preferredContainer || 'auto',
      useCompanion: Boolean(best.isSabrOnly && state.settings?.useCompanionFallback)
    }
  });
});

document.getElementById('btnRescan').addEventListener('click', async () => {
  await browser.runtime.sendMessage({ type: 'RESCAN_TAB' });
  await loadState();
});

document.getElementById('btnSidebar').addEventListener('click', () => {
  browser.sidebarAction?.open?.();
});

document.getElementById('btnOpenQueueSidebar').addEventListener('click', () => {
  browser.sidebarAction?.open?.();
});

document.getElementById('btnOptions').addEventListener('click', () => {
  browser.runtime.openOptionsPage();
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'QUEUE_UPDATED') {
    state.queue = msg.queue;
    renderQueueMini();
  } else if (msg?.type === 'TAB_MEDIA_UPDATED' && msg.tabId === state.tabId) {
    loadState();
  }
});

loadState();
