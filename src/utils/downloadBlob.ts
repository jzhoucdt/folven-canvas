import { runtimeAdapter, WebRuntimeAdapter, type RuntimeAdapter } from '../runtime/adapter';

export const BLOB_REVOKE_DELAY_MS = 60_000;

export type DownloadBlobMethod = 'native' | 'share' | 'anchor';

export interface DownloadBlobResult {
  method: DownloadBlobMethod;
  filename: string;
  cancelled?: boolean;
}

export interface DownloadBlobOptions {
  mimeType?: string;
  adapter?: RuntimeAdapter;
  isMobileWeb?: boolean;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;
const UNSAFE_FILENAME_CHARS = /[\\/:*?"<>|]+/g;
const MOBILE_USER_AGENT = /Android|iPhone|iPad|iPod|Mobile/i;
const MAX_FILENAME_LENGTH = 180;

/**
 * Strips path separators, traversal sequences, control characters, and OS-reserved symbols
 * so the filename is safe for both browser downloads and native cache files on Android.
 */
export function sanitizeDownloadFilename(filename: string): string {
  const cleaned = filename
    .replace(CONTROL_CHARS, '')
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .replace(/\.\.+/g, '.')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();

  if (!cleaned) return 'download';
  if (cleaned.length <= MAX_FILENAME_LENGTH) return cleaned;

  const dotIndex = cleaned.lastIndexOf('.');
  if (dotIndex > 0 && cleaned.length - dotIndex <= 16) {
    const ext = cleaned.slice(dotIndex);
    const stem = cleaned.slice(0, MAX_FILENAME_LENGTH - ext.length).trimEnd();
    return `${stem || 'download'}${ext}`;
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH).trimEnd() || 'download';
}

function detectMobileWeb(): boolean {
  if (typeof navigator === 'undefined') return false;
  return MOBILE_USER_AGENT.test(navigator.userAgent ?? '');
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: unknown }).name) : '';
  return name === 'AbortError';
}

function resolveOptions(mimeTypeOrOptions?: string | DownloadBlobOptions): DownloadBlobOptions {
  if (typeof mimeTypeOrOptions === 'string') {
    return { mimeType: mimeTypeOrOptions };
  }
  return mimeTypeOrOptions ?? {};
}

/**
 * Downloads or shares a Blob across Android native WebViews, mobile web browsers,
 * and desktop/legacy browsers:
 * 1. Native Android Tauri bridge (`runtimeAdapter.saveExportFile`)
 * 2. Web Share API (`navigator.canShare` / `navigator.share({ files })`) on mobile web
 * 3. DOM-attached `<a download>` click with 60,000 ms `URL.revokeObjectURL` deferral
 */
export async function downloadBlob(
  blob: Blob,
  filename: string,
  mimeTypeOrOptions?: string | DownloadBlobOptions,
): Promise<DownloadBlobResult> {
  const options = resolveOptions(mimeTypeOrOptions);
  const safeFilename = sanitizeDownloadFilename(filename);
  const resolvedMimeType = options.mimeType || blob.type || 'application/octet-stream';
  const typedBlob = !options.mimeType || blob.type === resolvedMimeType
    ? blob
    : new Blob([blob], { type: resolvedMimeType });

  const adapter = options.adapter ?? runtimeAdapter;

  // Tier 1: Native Android Tauri save/share bridge.
  // Skip awaiting WebRuntimeAdapter's no-op so desktop web downloads stay synchronous inside the user gesture.
  if (!(adapter instanceof WebRuntimeAdapter) && typeof adapter.saveExportFile === 'function') {
    try {
      const nativeResult = await adapter.saveExportFile(typedBlob, safeFilename, resolvedMimeType);
      if (nativeResult.status === 'saved') {
        return { method: 'native', filename: safeFilename };
      }
      if (nativeResult.status === 'cancelled') {
        return { method: 'native', filename: safeFilename, cancelled: true };
      }
    } catch (error) {
      if (isAbortError(error)) {
        return { method: 'native', filename: safeFilename, cancelled: true };
      }
      throw error;
    }
  }

  // Tier 2: Web Share API for files on mobile web browsers.
  const mobileWeb = options.isMobileWeb ?? detectMobileWeb();
  if (
    mobileWeb
    && typeof navigator !== 'undefined'
    && typeof navigator.canShare === 'function'
    && typeof navigator.share === 'function'
    && typeof File === 'function'
  ) {
    const file = new File([typedBlob], safeFilename, { type: resolvedMimeType });
    let canShareFiles = false;
    try {
      canShareFiles = navigator.canShare({ files: [file] });
    } catch {
      canShareFiles = false;
    }

    if (canShareFiles) {
      try {
        await navigator.share({ files: [file], title: safeFilename });
        return { method: 'share', filename: safeFilename };
      } catch (error) {
        if (isAbortError(error)) {
          return { method: 'share', filename: safeFilename, cancelled: true };
        }
        // Non-abort share errors (e.g. expired user gesture) fall through to anchor download.
      }
    }
  }

  // Tier 3: DOM-attached anchor fallback with 60,000 ms blob URL revocation deferral.
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('Cannot download file outside a browser document context');
  }

  const url = URL.createObjectURL(typedBlob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFilename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();

  const schedule = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
    ? window.setTimeout.bind(window)
    : setTimeout;

  schedule(() => {
    anchor.remove();
  }, 0);
  schedule(() => {
    URL.revokeObjectURL(url);
  }, BLOB_REVOKE_DELAY_MS);

  return { method: 'anchor', filename: safeFilename };
}
