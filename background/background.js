/**
 * Main background coordinator: settings, webRequest listeners, animated toolbar icon,
 * and message routing for Popup, Sidebar, Options, and Content scripts.
 */

import { DEFAULT_SETTINGS } from '../lib/constants.js';
import { BUILTIN_RULES, validateRuleset } from '../lib/site-rules.js';
import { MediaDetector } from './detector.js';
import { DownloadManager } from './downloader.js';

let settings = { ...DEFAULT_SETTINGS };
let activeRuleset = BUILTIN_RULES;
let animPhase = 0;
let animTimer = null;

function broadcast(msg) {
  browser.runtime.sendMessage(msg).catch(() => {});
}

const detector = new MediaDetector({
  getSettings: () => settings,
  onTabUpdated: (tabId) => {
    updateTabIcon(tabId);
    broadcast({ type: 'TAB_MEDIA_UPDATED', tabId });
  }
});

const downloader = new DownloadManager({
  getSettings: () => settings,
  onQueueChanged: (queue) => {
    broadcast({ type: 'QUEUE_UPDATED', queue });
  }
});

async function init() {
  const stored = await browser.storage.local.get(['settings', 'ruleset']);
  if (stored.settings) {
    settings = { ...DEFAULT_SETTINGS, ...stored.settings };
  }
  if (stored.ruleset) {
    const check = validateRuleset(stored.ruleset);
    if (check.valid) {
      activeRuleset = check.ruleset;
      detector.setRuleset(activeRuleset);
    }
  }
}

init();

// Animated canvas toolbar icon when media is detected (VDH-style 3-sphere pulse)
function renderAnimatedIconImageData(count, phase) {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, size, size);

  // Rounded dark badge
  ctx.fillStyle = count > 0 ? '#111827' : '#52525b';
  ctx.beginPath();
  ctx.roundRect(2, 2, 28, 28, 7);
  ctx.fill();

  const colors = count > 0 ? ['#ef4444', '#f59e0b', '#3b82f6'] : ['#a1a1aa', '#d4d4d8', '#71717a'];
  const angleOffset = count > 0 ? phase * 0.45 : 0;
  const cx = 16;
  const cy = 16;
  const orbit = count > 0 ? 5.5 + Math.sin(phase * 0.5) * 0.9 : 5.5;

  for (let i = 0; i < 3; i++) {
    const angle = angleOffset + (i * Math.PI * 2) / 3 - Math.PI / 2;
    const x = cx + Math.cos(angle) * orbit;
    const y = cy + Math.sin(angle) * orbit;
    ctx.fillStyle = colors[i];
    ctx.beginPath();
    ctx.arc(x, y, 4.3, 0, Math.PI * 2);
    ctx.fill();
  }

  return ctx.getImageData(0, 0, size, size);
}

function updateTabIcon(tabId) {
  if (tabId < 0) return;
  const { streams } = detector.getTabStreams(tabId);
  const count = streams.filter((s) => !s.isSubtitle).length;

  browser.browserAction.setBadgeText({
    tabId,
    text: count > 0 ? String(count > 99 ? '99+' : count) : ''
  }).catch(() => {});

  browser.browserAction.setBadgeBackgroundColor({
    tabId,
    color: '#2563eb'
  }).catch(() => {});

  if (count > 0) {
    browser.browserAction.setIcon({
      tabId,
      imageData: renderAnimatedIconImageData(count, animPhase)
    }).catch(() => {});
    ensureAnimationLoop();
  } else {
    browser.browserAction.setIcon({
      tabId,
      path: { 16: 'icons/icon-idle.svg', 32: 'icons/icon-idle.svg' }
    }).catch(() => {});
  }
}

function ensureAnimationLoop() {
  if (animTimer) return;
  animTimer = setInterval(async () => {
    try {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!activeTab) return;
      const { streams } = detector.getTabStreams(activeTab.id);
      const count = streams.filter((s) => !s.isSubtitle).length;
      if (count > 0) {
        animPhase = (animPhase + 1) % 64;
        browser.browserAction.setIcon({
          tabId: activeTab.id,
          imageData: renderAnimatedIconImageData(count, animPhase)
        }).catch(() => {});
      }
    } catch {
      // Ignore tab query errors
    }
  }, 160);
}

// Network monitoring listeners
browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => detector.handleBeforeSendHeaders(details),
  { urls: ['<all_urls>'] },
  ['requestHeaders']
);

browser.webRequest.onHeadersReceived.addListener(
  (details) => detector.handleHeadersReceived(details),
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

browser.tabs.onRemoved.addListener((tabId) => detector.clearTab(tabId));

browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.title || changeInfo.url) {
    detector.updateTabInfo(tabId, {
      title: changeInfo.title || tab?.title,
      pageUrl: changeInfo.url || tab?.url
    });
  }
});

browser.tabs.onActivated.addListener(({ tabId }) => {
  updateTabIcon(tabId);
});

// Unified RPC message handler
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || !msg.type) return undefined;

  switch (msg.type) {
    case 'CONTENT_METADATA': {
      const tabId = sender?.tab?.id;
      if (typeof tabId === 'number' && tabId >= 0) {
        detector.ingestContentMetadata(tabId, msg.payload);
      }
      return Promise.resolve({ ok: true });
    }

    case 'GET_TAB_STREAMS': {
      return (async () => {
        let tabId = msg.tabId;
        if (typeof tabId !== 'number') {
          const [active] = await browser.tabs.query({ active: true, currentWindow: true });
          tabId = active?.id ?? -1;
        }
        return {
          tabId,
          ...detector.getTabStreams(tabId),
          queue: downloader.getQueueSnapshot(),
          settings
        };
      })();
    }

    case 'RESCAN_TAB': {
      return (async () => {
        const [active] = await browser.tabs.query({ active: true, currentWindow: true });
        if (active?.id >= 0) {
          await browser.tabs.sendMessage(active.id, { type: 'REQUEST_RESCAN' }).catch(() => {});
          return { ok: true, ...detector.getTabStreams(active.id) };
        }
        return { ok: false };
      })();
    }

    case 'START_DOWNLOAD': {
      const job = downloader.enqueue(msg.payload);
      return Promise.resolve({ ok: true, job });
    }

    case 'GET_QUEUE':
      return Promise.resolve({ queue: downloader.getQueueSnapshot() });

    case 'CANCEL_JOB':
      downloader.cancel(msg.jobId);
      return Promise.resolve({ ok: true });

    case 'RETRY_JOB':
      downloader.retry(msg.jobId);
      return Promise.resolve({ ok: true });

    case 'REMOVE_JOB':
      downloader.removeJob(msg.jobId);
      return Promise.resolve({ ok: true });

    case 'CLEAR_COMPLETED':
      downloader.clearCompleted();
      return Promise.resolve({ ok: true });

    case 'OPEN_DOWNLOAD_FILE':
      if (typeof msg.downloadId === 'number') {
        browser.downloads.show(msg.downloadId).catch(() => {});
      }
      return Promise.resolve({ ok: true });

    case 'GET_SETTINGS':
      return Promise.resolve({ settings, ruleset: activeRuleset });

    case 'SAVE_SETTINGS': {
      return (async () => {
        settings = { ...DEFAULT_SETTINGS, ...(msg.settings || {}) };
        await browser.storage.local.set({ settings });
        broadcast({ type: 'SETTINGS_UPDATED', settings });
        return { ok: true, settings };
      })();
    }

    case 'SAVE_RULESET': {
      return (async () => {
        const check = validateRuleset(msg.ruleset);
        if (!check.valid) return { ok: false, error: check.error };
        activeRuleset = check.ruleset;
        detector.setRuleset(activeRuleset);
        await browser.storage.local.set({ ruleset: activeRuleset });
        return { ok: true, ruleset: activeRuleset };
      })();
    }

    case 'RESET_RULESET': {
      return (async () => {
        activeRuleset = BUILTIN_RULES;
        detector.setRuleset(activeRuleset);
        await browser.storage.local.set({ ruleset: activeRuleset });
        return { ok: true, ruleset: activeRuleset };
      })();
    }

    case 'UPDATE_RULESET_FROM_URL': {
      return (async () => {
        const url = msg.url || settings.rulesUpdateUrl;
        if (!url) return { ok: false, error: 'URL правил не указан' };
        const res = await fetch(url);
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const json = await res.json();
        const check = validateRuleset(json);
        if (!check.valid) return { ok: false, error: check.error };
        activeRuleset = check.ruleset;
        detector.setRuleset(activeRuleset);
        await browser.storage.local.set({ ruleset: activeRuleset });
        return { ok: true, ruleset: activeRuleset };
      })();
    }

    case 'CHECK_COMPANION': {
      return (async () => {
        try {
          if (!browser.runtime.sendNativeMessage) {
            return { available: false, reason: 'nativeMessaging permission not granted' };
          }
          const resp = await browser.runtime.sendNativeMessage(
            settings.companionHostName || 'streamforge_companion',
            { action: 'ping' }
          );
          return { available: Boolean(resp?.ok), info: resp };
        } catch (err) {
          return { available: false, reason: err.message };
        }
      })();
    }

    default:
      return undefined;
  }
});
