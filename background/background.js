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
    if (settings.serverUrl === 'https://zoning-spin-kodak-supervision.trycloudflare.com') {
      settings.serverUrl = DEFAULT_SETTINGS.serverUrl;
    }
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

const activeLogoImg = new Image();
activeLogoImg.src = browser.runtime.getURL('icons/logo-48.png');

// Animated canvas toolbar icon using reversex yt logo when media is detected
function renderAnimatedIconImageData(count, phase) {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, size, size);

  if (activeLogoImg.complete && activeLogoImg.naturalWidth > 0) {
    const scale = count > 0 ? 0.92 + Math.sin(phase * 0.4) * 0.08 : 0.9;
    const drawSize = size * scale;
    const offset = (size - drawSize) / 2;
    ctx.drawImage(activeLogoImg, offset, offset, drawSize, drawSize);
    return ctx.getImageData(0, 0, size, size);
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
    color: '#0a84ff'
  }).catch(() => {});

  if (count > 0) {
    if (activeLogoImg.complete && activeLogoImg.naturalWidth > 0) {
      browser.browserAction.setIcon({
        tabId,
        imageData: renderAnimatedIconImageData(count, animPhase)
      }).catch(() => {});
    } else {
      browser.browserAction.setIcon({
        tabId,
        path: { 16: 'icons/logo-16.png', 32: 'icons/logo-32.png' }
      }).catch(() => {});
    }
    ensureAnimationLoop();
  } else {
    browser.browserAction.setIcon({
      tabId,
      path: { 16: 'icons/logo-idle-16.png', 32: 'icons/logo-idle-32.png' }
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

const serverFormatsCache = new Map();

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

    case 'GET_SERVER_FORMATS': {
      return (async () => {
        const pageUrl = msg.url;
        if (!pageUrl || settings.backendMode === 'browser') return { ok: false };
        const cached = serverFormatsCache.get(pageUrl);
        if (cached && Date.now() - cached.ts < 120000) {
          return cached.data;
        }
        const activeUrl = await downloader.resolveActiveServerUrl(settings);
        if (!activeUrl) return { ok: false };
        try {
          const base = activeUrl.replace(/\/+$/, '');
          const res = await fetch(`${base}/formats?url=${encodeURIComponent(pageUrl)}`);
          if (!res.ok) return { ok: false };
          const data = await res.json();
          if (data?.ok) {
            serverFormatsCache.set(pageUrl, { ts: Date.now(), data });
            if (serverFormatsCache.size > 30) {
              serverFormatsCache.delete(serverFormatsCache.keys().next().value);
            }
          }
          return data;
        } catch {
          return { ok: false };
        }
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

    case 'CHECK_SERVER': {
      return (async () => {
        const base = (msg.url || settings.serverUrl || '').replace(/\/+$/, '');
        if (!base) return { available: false, reason: 'URL сервера не указан' };
        try {
          const res = await fetch(`${base}/health`);
          if (!res.ok) return { available: false, reason: `HTTP ${res.status}` };
          const info = await res.json();
          return { available: Boolean(info?.ok), info };
        } catch (err) {
          return { available: false, reason: err.message };
        }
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
