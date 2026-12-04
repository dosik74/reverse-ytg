/**
 * Shared constants, MIME mappings, and default extension settings.
 */

export const DEFAULT_SETTINGS = {
  preferredQuality: 'max', // 'max' | '2160' | '1440' | '1080' | '720' | '480'
  preferredContainer: 'auto', // 'auto' | 'mp4' | 'mkv' | 'webm' | 'm4a' | 'mp3'
  preferredAudioLang: 'ru,en', // comma-separated priority list
  preferredSubLang: 'ru,en',
  autoDownloadSubtitles: false,
  smartNamingTemplate: '{title} [{quality}]',
  subfolderTemplate: 'StreamForge/{domain}',
  maxConcurrentDownloads: 2,
  maxSegmentConcurrency: 6,
  minDirectFileSizeBytes: 32 * 1024, // ignore tiny <32KB probe blobs unless manifest
  ignoreMediaSegments: true, // hide raw .ts/.m4s chunks when playlist exists
  backendMode: 'server', // 'auto' | 'server' | 'companion' | 'browser'
  serverUrl: 'https://captain-florist-guarantees-reveal.trycloudflare.com',
  fallbackServerUrls: [
    'http://100.70.142.15:8080/ytdl',
    'http://192.168.1.170:8080/ytdl'
  ],
  useCompanionFallback: false,
  companionHostName: 'streamforge_companion',
  rulesUpdateUrl: '',
  theme: 'dark'
};

export const STREAM_KIND = {
  DIRECT: 'direct',
  HLS: 'hls',
  DASH: 'dash',
  ADAPTIVE_PAIR: 'adaptive-pair',
  AUDIO: 'audio',
  SUBTITLE: 'subtitle'
};

export const DOWNLOAD_STATUS = {
  QUEUED: 'queued',
  DOWNLOADING: 'downloading',
  MUXING: 'muxing',
  SAVING: 'saving',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELED: 'canceled'
};

export const MEDIA_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'flv', 'ts', 'm2ts',
  'm4a', 'mp3', 'aac', 'ogg', 'opus', 'wav', 'flac'
]);

export const MANIFEST_EXTENSIONS = new Set(['m3u8', 'mpd']);

export const SUBTITLE_EXTENSIONS = new Set(['vtt', 'srt', 'ass', 'ssa', 'ttml']);

export const SEGMENT_EXTENSIONS = new Set(['ts', 'm4s', 'm4f', 'cmf', 'cmfv', 'cmfa']);

export const VIDEO_MIME_PREFIXES = ['video/'];
export const AUDIO_MIME_PREFIXES = ['audio/'];

export const HLS_MIMES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
]);

export const DASH_MIMES = new Set([
  'application/dash+xml',
  'video/vnd.mpeg.dash.mpd'
]);

export const SUBTITLE_MIMES = new Set([
  'text/vtt',
  'application/x-subrip',
  'text/srt',
  'application/ttml+xml'
]);

export const DRM_SYSTEM_UUIDS = {
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  '9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
  '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'Common Encryption (CENC)'
};
