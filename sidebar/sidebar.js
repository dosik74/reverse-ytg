import { DOWNLOAD_STATUS } from '../lib/constants.js';

const queueListEl = document.getElementById('queueList');
const sidebarStreamsEl = document.getElementById('sidebarStreams');
const queueBadge = document.getElementById('queueBadge');
const streamBadge = document.getElementById('streamBadge');
const activeTabTitle = document.getElementById('activeTabTitle');

const STATUS_LABELS = {
  [DOWNLOAD_STATUS.QUEUED]: 'В очереди',
  [DOWNLOAD_STATUS.DOWNLOADING]: 'Загрузка',
  [DOWNLOAD_STATUS.MUXING]: 'Склейка',
  [DOWNLOAD_STATUS.SAVING]: 'Сохранение',
  [DOWNLOAD_STATUS.COMPLETED]: 'Готово',
  [DOWNLOAD_STATUS.FAILED]: 'Ошибка',
  [DOWNLOAD_STATUS.CANCELED]: 'Отменено'
};

let currentTabId = -1;
let currentStreams = [];
let currentMeta = {};
let currentQueue = [];
let currentSettings = {};

function formatSize(bytes) {
  if (!bytes) return '0 Б';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function refreshAll() {
  const data = await browser.runtime.sendMessage({ type: 'GET_TAB_STREAMS' });
  currentTabId = data.tabId;
  currentStreams = data.streams || [];
  currentMeta = data.meta || {};
  currentQueue = data.queue || [];
  currentSettings = data.settings || {};
  renderQueue();
  renderStreams();
}

function renderQueue() {
  queueBadge.textContent = String(currentQueue.length);
  if (currentQueue.length === 0) {
    queueListEl.innerHTML = `<div class="empty">Очередь загрузок пуста</div>`;
    return;
  }

  queueListEl.innerHTML = '';
  for (const job of currentQueue) {
    const card = document.createElement('div');
    card.className = 'card';

    const segInfo = job.segmentsTotal > 0 ? ` • сегм. ${job.segmentsDone}/${job.segmentsTotal}` : '';
    const speedInfo = job.status === DOWNLOAD_STATUS.DOWNLOADING && job.speedBps > 0
      ? ` • ${formatSize(job.speedBps)}/с`
      : '';

    const isDone = job.status === DOWNLOAD_STATUS.COMPLETED;
    const isErr = job.status === DOWNLOAD_STATUS.FAILED;
    const isActive = [
      DOWNLOAD_STATUS.QUEUED,
      DOWNLOAD_STATUS.DOWNLOADING,
      DOWNLOAD_STATUS.MUXING,
      DOWNLOAD_STATUS.SAVING
    ].includes(job.status);

    card.innerHTML = `
      <div class="job-title">${escapeHtml(job.filename)}</div>
      <div class="job-meta">
        <span class="status-pill st-${job.status}">${STATUS_LABELS[job.status] || job.status}</span>
        <span>${job.detail ? `${escapeHtml(job.detail)} • ` : ''}${formatSize(job.downloadedBytes)}${segInfo}${speedInfo} (${job.progress}%)</span>
      </div>
      <div class="bar"><div class="bar-fill ${isDone ? 'done' : isErr ? 'err' : ''}" style="width:${job.progress}%"></div></div>
      ${job.error ? `<div class="error-text">${escapeHtml(job.error)}</div>` : ''}
    `;

    const actions = document.createElement('div');
    actions.className = 'job-actions';

    if (isDone && typeof job.downloadId === 'number') {
      const btnOpen = document.createElement('button');
      btnOpen.className = 'btn-small';
      btnOpen.textContent = '📂 Показать файл';
      btnOpen.addEventListener('click', () => {
        browser.runtime.sendMessage({ type: 'OPEN_DOWNLOAD_FILE', downloadId: job.downloadId });
      });
      actions.appendChild(btnOpen);
    }

    if (isActive) {
      const btnCancel = document.createElement('button');
      btnCancel.className = 'btn-small';
      btnCancel.textContent = '✕ Отмена';
      btnCancel.addEventListener('click', () => {
        browser.runtime.sendMessage({ type: 'CANCEL_JOB', jobId: job.id });
      });
      actions.appendChild(btnCancel);
    }

    if (isErr || job.status === DOWNLOAD_STATUS.CANCELED) {
      const btnRetry = document.createElement('button');
      btnRetry.className = 'btn-small';
      btnRetry.textContent = '↻ Повтор';
      btnRetry.addEventListener('click', () => {
        browser.runtime.sendMessage({ type: 'RETRY_JOB', jobId: job.id });
      });
      actions.appendChild(btnRetry);
    }

    if (!isActive) {
      const btnRemove = document.createElement('button');
      btnRemove.className = 'btn-small';
      btnRemove.textContent = 'Удалить';
      btnRemove.addEventListener('click', () => {
        browser.runtime.sendMessage({ type: 'REMOVE_JOB', jobId: job.id });
      });
      actions.appendChild(btnRemove);
    }

    card.appendChild(actions);
    queueListEl.appendChild(card);
  }
}

function renderStreams() {
  activeTabTitle.textContent = currentMeta.title || 'Текущая вкладка';
  streamBadge.textContent = String(currentStreams.length);
  if (currentStreams.length === 0) {
    sidebarStreamsEl.innerHTML = `<div class="empty">Потоки на текущей вкладке не найдены</div>`;
    return;
  }

  const hasExternalBackend = Boolean(currentSettings.serverUrl && currentSettings.backendMode !== 'browser') || Boolean(currentSettings.useCompanionFallback);
  sidebarStreamsEl.innerHTML = '';
  for (const s of currentStreams) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="job-title">${escapeHtml(s.qualityLabel || s.protocol)} • ${escapeHtml(s.protocol)}</div>
      <div class="job-meta">
        <span>${escapeHtml(s.codecs || s.ext || '')}</span>
        <span>${s.sizeBytes ? formatSize(s.sizeBytes) : ''}</span>
      </div>
    `;
    const btn = document.createElement('button');
    btn.className = 'btn-small';
    btn.textContent = s.drmProtected ? `DRM (${s.drmSystem})` : (s.missingAudio && !hasExternalBackend ? '🔇 Нет звука' : '⬇ Скачать');
    btn.disabled = Boolean(s.drmProtected || (s.missingAudio && !hasExternalBackend));
    btn.addEventListener('click', () => {
      browser.runtime.sendMessage({
        type: 'START_DOWNLOAD',
        payload: { stream: s }
      });
    });
    card.appendChild(btn);
    sidebarStreamsEl.appendChild(card);
  }
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.dataset.tab;
    document.getElementById('panelQueue').classList.toggle('hidden', target !== 'queue');
    document.getElementById('panelStreams').classList.toggle('hidden', target !== 'streams');
  });
});

document.getElementById('btnClearDone').addEventListener('click', () => {
  browser.runtime.sendMessage({ type: 'CLEAR_COMPLETED' });
});

document.getElementById('btnRescan').addEventListener('click', async () => {
  await browser.runtime.sendMessage({ type: 'RESCAN_TAB' });
  refreshAll();
});

document.getElementById('btnSettings').addEventListener('click', () => {
  browser.runtime.openOptionsPage();
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'QUEUE_UPDATED') {
    currentQueue = msg.queue;
    renderQueue();
  } else if (msg?.type === 'TAB_MEDIA_UPDATED' && msg.tabId === currentTabId) {
    refreshAll();
  }
});

browser.tabs.onActivated.addListener(() => refreshAll());
refreshAll();
