const storageKey = 'inkos:video-volume';
let fallback: number | undefined;

export function readVideoVolumePreference(defaultValue = 1): number {
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === null) return defaultValue;
    const value = Number(stored);
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : defaultValue;
  } catch {
    return fallback ?? defaultValue;
  }
}

export function writeVideoVolumePreference(value: number): void {
  if (!Number.isFinite(value)) return;
  const normalized = Math.min(1, Math.max(0, Math.round(value * 100) / 100));
  fallback = normalized;
  try { window.localStorage.setItem(storageKey, String(normalized)); }
  catch { /* Keep the preference for other players in this session. */ }
}

const playbackRateStorageKey = 'inkos:video-playback-rate';
let playbackRateFallback: number | undefined;

export function readVideoPlaybackRatePreference(defaultValue = 1): number {
  try {
    const stored = window.localStorage.getItem(playbackRateStorageKey);
    if (stored === null) return defaultValue;
    const value = Number(stored);
    return Number.isFinite(value) && value >= 0.25 && value <= 4 ? value : defaultValue;
  } catch {
    return playbackRateFallback ?? defaultValue;
  }
}

export function writeVideoPlaybackRatePreference(value: number): void {
  if (!Number.isFinite(value) || value < 0.25 || value > 4) return;
  const normalized = Math.round(value * 100) / 100;
  playbackRateFallback = normalized;
  try { window.localStorage.setItem(playbackRateStorageKey, String(normalized)); }
  catch { /* Keep the preference for other players in this session. */ }
}
