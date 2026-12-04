import { DOWNLOAD_STATUS, STREAM_KIND } from '../lib/constants.js';
import { renderSmartName } from '../lib/smart-naming.js';

const pageTitleEl = document.getElementById('pageTitle');
const posterWrapEl = document.getElementById('posterWrap');
const heroPosterEl = document.getElementById('heroPoster');
const heroDurationEl = document.getElementById('heroDuration');
const heroAvatarEl = document.getElementById('heroAvatar');
const heroChannelEl = document.getElementById('heroChannel');
const streamListEl = document.getElementById('streamList');
const btnDownloadMax = document.getElementById('btnDownloadMax');
const queuePreviewEl = document.getElementById('queuePreview');
const queueMiniListEl = document.getElementById('queueMiniList');

let state = { tabId: -1, meta: {}, streams: [], queue: [], settings: {} };
let serverInfo = null;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function loadState() {
  const resp = await browser.runtime.sendMessage({ type: 'GET_TAB_STREAMS' });
  state = resp;
  render();

  const pageUrl = state.meta?.pageUrl || '';
  if (pageUrl && state.settings?.backendMode !== 'browser' && !serverInfo) {
    browser.runtime.sendMessage({ type: 'GET_SERVER_FORMATS', url: pageUrl }).then((res) => {
      if (res?.ok) {
        serverInfo = res;
        render();
      }
    }).catch(() => {});
  }
}

function renderHero() {
  const title = serverInfo?.title || state.meta?.title || 'Текущая вкладка';
  const thumb = state.meta?.thumbnail || serverInfo?.thumbnail || '';
  const channel = state.meta?.channelName || serverInfo?.channel || '';
  const avatar = state.meta?.channelAvatar || '';
  const duration = state.meta?.duration || serverInfo?.duration || 0;

  pageTitleEl.textContent = title;

  if (thumb) {
    heroPosterEl.src = thumb;
    posterWrapEl.classList.remove('hidden');
  } else {
    posterWrapEl.classList.add('hidden');
  }

  const durStr = formatDuration(duration);
  if (durStr) {
    heroDurationEl.textContent = durStr;
    heroDurationEl.classList.remove('hidden');
  } else {
    heroDurationEl.classList.add('hidden');
  }

  if (avatar) {
    heroAvatarEl.src = avatar;
    heroAvatarEl.classList.remove('hidden');
  } else {
    heroAvatarEl.classList.add('hidden');
  }

  heroChannelEl.textContent = channel || (state.meta?.pageUrl ? new URL(state.meta.pageUrl).hostname.replace(/^www\./, '') : '');
}

function buildServerCard() {
  if (!serverInfo?.ok || !Array.isArray(serverInfo.qualities) || serverInfo.qualities.length === 0) {
    return null;
  }

  const topQ = serverInfo.qualities[0];
  const card = document.createElement('div');
  card.className = 'stream-card';

  const is4k = (topQ.height || 0) >= 2160;
  const top = document.createElement('div');
  top.className = 'stream-top';
  top.innerHTML = `
    <div class="badges">
      <span class="badge ${is4k ? 'badge-4k' : 'badge-q'}">${topQ.height}p</span>
      <span class="badge badge-server">SERVER • СО ЗВУКОМ</span>
      ${topQ.fps ? `<span class="badge">${topQ.fps}fps</span>` : ''}
      ${topQ.vcodec ? `<span class="badge">${escapeHtml(topQ.vcodec)}</span>` : ''}
    </div>
    <div class="meta-line">${formatBytes(topQ.filesize)}</div>
  `;
  card.appendChild(top);

  const controls = document.createElement('div');
  controls.className = 'controls-grid';

  const qualitySelect = document.createElement('select');
  for (const q of serverInfo.qualities) {
    const opt = document.createElement('option');
    opt.value = String(q.height);
    const sz = q.filesize ? ` • ${formatBytes(q.filesize)}` : '';
    const fps = q.fps > 30 ? ` ${q.fps}fps` : '';
    opt.textContent = `Качество: ${q.height}p${fps}${sz}`;
    qualitySelect.appendChild(opt);
  }

  const containerSelect = document.createElement('select');
  for (const [val, label] of [
    ['mp4', 'MP4 (H.264/AAC)'],
    ['mkv', 'MKV (универсальный)'],
    ['webm', 'WebM (VP9/Opus)'],
    ['m4a', 'Только звук (M4A)'],
    ['mp3', 'Только звук (MP3)']
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === state.settings?.preferredContainer) opt.selected = true;
    containerSelect.appendChild(opt);
  }

  controls.append(qualitySelect, containerSelect);
  card.appendChild(controls);

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const nameInput = document.createElement('input');
  nameInput.className = 'name-input';

  const syncName = () => {
    const h = Number(qualitySelect.value) || topQ.height;
    nameInput.value = renderSmartName(state.settings?.smartNamingTemplate, {
      title: serverInfo.title || state.meta?.title,
      height: h,
      qualityLabel: `${h}p`,
      pageUrl: state.meta?.pageUrl
    });
  };
  syncName();
  qualitySelect.addEventListener('change', syncName);

  const btnDl = document.createElement('button');
  btnDl.className = 'btn-primary btn-sm';
  btnDl.textContent = '⬇ Скачать';
  btnDl.addEventListener('click', async () => {
    const h = Number(qualitySelect.value) || topQ.height;
    await browser.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      payload: {
        stream: {
          id: `srv:${state.meta?.pageUrl}:${h}`,
          url: state.meta?.pageUrl,
          pageUrl: state.meta?.pageUrl,
          title: serverInfo.title || state.meta?.title,
          kind: STREAM_KIND.ADAPTIVE_PAIR,
          protocol: 'SERVER',
          height: h,
          qualityLabel: `${h}p`,
          hasVideo: true,
          hasAudio: true,
          ext: containerSelect.value === 'auto' ? 'mp4' : containerSelect.value
        },
        container: containerSelect.value,
        customName: nameInput.value
      }
    });
    btnDl.textContent = '✓ В очереди';
    setTimeout(() => { btnDl.textContent = '⬇ Скачать'; }, 1200);
  });

  actions.append(nameInput, btnDl);
  card.appendChild(actions);
  return card;
}

function buildGroupedSubtitlesCard(subStreams) {
  if (!subStreams || subStreams.length === 0) return null;
  const card = document.createElement('div');
  card.className = 'stream-card';

  const top = document.createElement('div');
  top.className = 'stream-top';
  top.innerHTML = `
    <div class="badges">
      <span class="badge badge-sub">Субтитры (${subStreams.length})</span>
      <span class="badge badge-proto">SUB</span>
    </div>
  `;
  card.appendChild(top);

  const controls = document.createElement('div');
  controls.className = 'controls-grid';

  const subSelect = document.createElement('select');
  for (const s of subStreams) {
    const opt = document.createElement('option');
    opt.value = s.url;
    opt.textContent = `${s.qualityLabel || s.lang} (${s.lang || 'sub'})`;
    subSelect.appendChild(opt);
  }

  const fmtSelect = document.createElement('select');
  fmtSelect.innerHTML = `<option value="vtt">WebVTT (.vtt)</option><option value="srt">SubRip (.srt)</option>`;
  controls.append(subSelect, fmtSelect);
  card.appendChild(controls);

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const nameInput = document.createElement('input');
  nameInput.className = 'name-input';
  nameInput.value = renderSmartName(state.settings?.smartNamingTemplate, {
    title: serverInfo?.title || state.meta?.title,
    qualityLabel: subStreams[0].lang || 'sub',
    pageUrl: state.meta?.pageUrl
  });

  const btnDl = document.createElement('button');
  btnDl.className = 'btn-primary btn-sm';
  btnDl.textContent = '⬇ Скачать';
  btnDl.addEventListener('click', async () => {
    const chosen = subStreams.find((s) => s.url === subSelect.value) || subStreams[0];
    await browser.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      payload: {
        stream: chosen,
        container: fmtSelect.value,
        customName: nameInput.value
      }
    });
    btnDl.textContent = '✓ В очереди';
    setTimeout(() => { btnDl.textContent = '⬇ Скачать'; }, 1200);
  });

  actions.append(nameInput, btnDl);
  card.appendChild(actions);
  return card;
}

function render() {
  renderHero();

  const hasExternalBackend = Boolean((state.settings?.serverUrl || state.settings?.fallbackServerUrls?.length) && state.settings?.backendMode !== 'browser') || Boolean(state.settings?.useCompanionFallback);
  const videoStreams = (state.streams || []).filter((s) => !s.isSubtitle);
  const subStreams = (state.streams || []).filter((s) => s.isSubtitle);
  const downloadable = videoStreams.filter((s) => !s.isAudioOnly && !s.drmProtected && (!s.missingAudio || hasExternalBackend));
  btnDownloadMax.disabled = downloadable.length === 0 && !(serverInfo?.qualities?.length > 0);

  streamListEl.innerHTML = '';

  const srvCard = buildServerCard();
  if (srvCard) streamListEl.appendChild(srvCard);

  // If server qualities are loaded on YouTube, avoid showing redundant low-res 360p card unless there are other non-YT streams
  const visibleStreams = srvCard
    ? videoStreams.filter((s) => s.protocol !== 'YT' && s.protocol !== 'YT-VIDEO')
    : videoStreams;

  for (const s of visibleStreams) {
    streamListEl.appendChild(renderStreamCard(s, hasExternalBackend));
  }

  const subCard = buildGroupedSubtitlesCard(subStreams);
  if (subCard) streamListEl.appendChild(subCard);

  if (streamListEl.children.length === 0) {
    streamListEl.innerHTML = `<div class="empty">Медиапотоки пока не обнаружены.<br>Запустите видео на странице и нажмите ↻.</div>`;
  }

  renderQueueMini();
}

function renderStreamCard(stream, hasExternalBackend) {
  const card = document.createElement('div');
  card.className = 'stream-card';

  const is4k = (stream.height || 0) >= 2160;
  const qBadgeClass = stream.isAudioOnly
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
    ${stream.missingAudio && !hasExternalBackend ? `<span class="badge badge-sabr">🔇 нет звука</span>` : ''}
    ${stream.drmProtected ? `<span class="badge badge-drm">DRM: ${escapeHtml(stream.drmSystem || 'Защита')}</span>` : ''}
  `;

  const metaLine = document.createElement('div');
  metaLine.className = 'meta-line';
  const metaParts = [
    formatBytes(stream.sizeBytes),
    formatDuration(stream.duration),
    stream.bitrate ? `${Math.round(stream.bitrate / 1000)} kbps` : ''
  ].filter(Boolean);
  metaLine.textContent = metaParts.join(' • ');

  top.append(badges, metaLine);
  card.appendChild(top);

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
      if (stream.audioUrl && val === stream.audioUrl) opt.selected = true;
      audioSelect.appendChild(opt);
    }
    controls.appendChild(audioSelect);
  }

  const containerSelect = document.createElement('select');
  const containers = stream.isAudioOnly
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

  const btnDl = document.createElement('button');
  btnDl.className = 'btn-primary btn-sm';
  btnDl.textContent = stream.drmProtected ? 'DRM' : (stream.missingAudio && !hasExternalBackend ? '🔇 Нет звука' : '⬇ Скачать');
  btnDl.disabled = Boolean(stream.drmProtected || (stream.missingAudio && !hasExternalBackend));

  btnDl.addEventListener('click', async () => {
    await browser.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      payload: {
        stream,
        variantUrl: variantSelect?.value || null,
        audioUrl: audioSelect?.value || null,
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
      ${job.detail ? `<div class="mini-job-detail">${escapeHtml(job.detail)}</div>` : ''}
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
  if (serverInfo?.qualities?.length > 0) {
    const topQ = serverInfo.qualities[0];
    await browser.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      payload: {
        stream: {
          id: `srv:${state.meta?.pageUrl}:${topQ.height}`,
          url: state.meta?.pageUrl,
          pageUrl: state.meta?.pageUrl,
          title: serverInfo.title || state.meta?.title,
          kind: STREAM_KIND.ADAPTIVE_PAIR,
          protocol: 'SERVER',
          height: topQ.height,
          qualityLabel: `${topQ.height}p`,
          hasVideo: true,
          hasAudio: true,
          ext: 'mp4'
        },
        container: state.settings?.preferredContainer || 'auto'
      }
    });
    return;
  }

  const hasExternalBackend = Boolean((state.settings?.serverUrl || state.settings?.fallbackServerUrls?.length) && state.settings?.backendMode !== 'browser') || Boolean(state.settings?.useCompanionFallback);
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
  serverInfo = null;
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
