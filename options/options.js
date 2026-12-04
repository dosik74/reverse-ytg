import { buildDownloadFilename } from '../lib/smart-naming.js';

const els = {
  preferredQuality: document.getElementById('preferredQuality'),
  preferredContainer: document.getElementById('preferredContainer'),
  preferredAudioLang: document.getElementById('preferredAudioLang'),
  preferredSubLang: document.getElementById('preferredSubLang'),
  smartNamingTemplate: document.getElementById('smartNamingTemplate'),
  subfolderTemplate: document.getElementById('subfolderTemplate'),
  maxConcurrentDownloads: document.getElementById('maxConcurrentDownloads'),
  maxSegmentConcurrency: document.getElementById('maxSegmentConcurrency'),
  minFileSizeKb: document.getElementById('minFileSizeKb'),
  ignoreMediaSegments: document.getElementById('ignoreMediaSegments'),
  rulesUpdateUrl: document.getElementById('rulesUpdateUrl'),
  rulesetEditor: document.getElementById('rulesetEditor'),
  backendMode: document.getElementById('backendMode'),
  serverUrl: document.getElementById('serverUrl'),
  serverStatus: document.getElementById('serverStatus'),
  useCompanionFallback: document.getElementById('useCompanionFallback'),
  companionHostName: document.getElementById('companionHostName'),
  namingPreview: document.getElementById('namingPreview'),
  rulesStatus: document.getElementById('rulesStatus'),
  companionStatus: document.getElementById('companionStatus'),
  saveStatus: document.getElementById('saveStatus')
};

function updatePreview() {
  const preview = buildDownloadFilename({
    template: els.smartNamingTemplate.value,
    subfolderTemplate: els.subfolderTemplate.value,
    ext: 'mp4',
    meta: {
      title: 'Пример Видео 4K',
      height: 2160,
      width: 3840,
      fps: 60,
      codec: 'VP9',
      pageUrl: 'https://www.youtube.com/watch?v=demo',
      lang: 'ru'
    }
  });
  els.namingPreview.textContent = `Downloads/${preview}`;
}

async function load() {
  const { settings, ruleset } = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' });
  els.preferredQuality.value = settings.preferredQuality;
  els.preferredContainer.value = settings.preferredContainer;
  els.preferredAudioLang.value = settings.preferredAudioLang;
  els.preferredSubLang.value = settings.preferredSubLang;
  els.smartNamingTemplate.value = settings.smartNamingTemplate;
  els.subfolderTemplate.value = settings.subfolderTemplate;
  els.maxConcurrentDownloads.value = settings.maxConcurrentDownloads;
  els.maxSegmentConcurrency.value = settings.maxSegmentConcurrency;
  els.minFileSizeKb.value = Math.round((settings.minDirectFileSizeBytes || 0) / 1024);
  els.ignoreMediaSegments.checked = Boolean(settings.ignoreMediaSegments);
  els.rulesUpdateUrl.value = settings.rulesUpdateUrl || '';
  els.backendMode.value = settings.backendMode || 'auto';
  els.serverUrl.value = settings.serverUrl ?? '';
  els.useCompanionFallback.checked = Boolean(settings.useCompanionFallback);
  els.companionHostName.value = settings.companionHostName || 'streamforge_companion';
  els.rulesetEditor.value = JSON.stringify(ruleset, null, 2);
  updatePreview();
}

document.querySelectorAll('.chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    els.smartNamingTemplate.value += btn.dataset.token;
    updatePreview();
  });
});

els.smartNamingTemplate.addEventListener('input', updatePreview);
els.subfolderTemplate.addEventListener('input', updatePreview);

document.getElementById('btnSaveSettings').addEventListener('click', async () => {
  const settings = {
    preferredQuality: els.preferredQuality.value,
    preferredContainer: els.preferredContainer.value,
    preferredAudioLang: els.preferredAudioLang.value.trim(),
    preferredSubLang: els.preferredSubLang.value.trim(),
    smartNamingTemplate: els.smartNamingTemplate.value,
    subfolderTemplate: els.subfolderTemplate.value,
    maxConcurrentDownloads: Number(els.maxConcurrentDownloads.value) || 2,
    maxSegmentConcurrency: Number(els.maxSegmentConcurrency.value) || 6,
    minDirectFileSizeBytes: (Number(els.minFileSizeKb.value) || 0) * 1024,
    ignoreMediaSegments: els.ignoreMediaSegments.checked,
    rulesUpdateUrl: els.rulesUpdateUrl.value.trim(),
    backendMode: els.backendMode.value,
    serverUrl: els.serverUrl.value.trim(),
    useCompanionFallback: els.useCompanionFallback.checked,
    companionHostName: els.companionHostName.value.trim() || 'streamforge_companion'
  };
  await browser.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });
  els.saveStatus.textContent = 'Настройки сохранены!';
  setTimeout(() => { els.saveStatus.textContent = ''; }, 2500);
});

document.getElementById('btnSaveRules').addEventListener('click', async () => {
  els.rulesStatus.className = 'status-msg';
  try {
    const parsed = JSON.parse(els.rulesetEditor.value);
    const res = await browser.runtime.sendMessage({ type: 'SAVE_RULESET', ruleset: parsed });
    if (!res.ok) {
      els.rulesStatus.className = 'status-msg err';
      els.rulesStatus.textContent = res.error;
    } else {
      els.rulesStatus.textContent = `Применены правила v${res.ruleset.version}`;
    }
  } catch (err) {
    els.rulesStatus.className = 'status-msg err';
    els.rulesStatus.textContent = `Ошибка JSON: ${err.message}`;
  }
});

document.getElementById('btnResetRules').addEventListener('click', async () => {
  const res = await browser.runtime.sendMessage({ type: 'RESET_RULESET' });
  els.rulesetEditor.value = JSON.stringify(res.ruleset, null, 2);
  els.rulesStatus.className = 'status-msg';
  els.rulesStatus.textContent = 'Правила сброшены';
});

document.getElementById('btnUpdateRulesUrl').addEventListener('click', async () => {
  els.rulesStatus.className = 'status-msg';
  els.rulesStatus.textContent = 'Загрузка...';
  const res = await browser.runtime.sendMessage({
    type: 'UPDATE_RULESET_FROM_URL',
    url: els.rulesUpdateUrl.value.trim()
  });
  if (!res.ok) {
    els.rulesStatus.className = 'status-msg err';
    els.rulesStatus.textContent = res.error;
  } else {
    els.rulesetEditor.value = JSON.stringify(res.ruleset, null, 2);
    els.rulesStatus.textContent = `Обновлено до v${res.ruleset.version}`;
  }
});

document.getElementById('btnCheckServer').addEventListener('click', async () => {
  els.serverStatus.className = 'status-msg';
  els.serverStatus.textContent = 'Проверка...';
  const res = await browser.runtime.sendMessage({
    type: 'CHECK_SERVER',
    url: els.serverUrl.value.trim()
  });
  if (res.available) {
    els.serverStatus.textContent = `Онлайн (yt-dlp: ${res.info?.ytDlp ? 'да' : 'нет'}, ffmpeg: ${res.info?.ffmpeg ? 'да' : 'нет'})`;
  } else {
    els.serverStatus.className = 'status-msg err';
    els.serverStatus.textContent = `Недоступен: ${res.reason || 'ошибка'}`;
  }
});

document.getElementById('btnCheckCompanion').addEventListener('click', async () => {
  const granted = await browser.permissions?.request?.({ permissions: ['nativeMessaging'] }).catch(() => false);
  const res = await browser.runtime.sendMessage({ type: 'CHECK_COMPANION' });
  if (res.available) {
    els.companionStatus.className = 'status-msg';
    els.companionStatus.textContent = `Подключён (${res.info?.version || 'ok'})`;
  } else {
    els.companionStatus.className = 'status-msg err';
    els.companionStatus.textContent = granted === false
      ? 'Нет разрешения nativeMessaging'
      : `Не обнаружен: ${res.reason || 'не установлен'}`;
  }
});

load();
