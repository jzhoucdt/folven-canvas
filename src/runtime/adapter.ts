import { Channel, invoke } from '@tauri-apps/api/core';
import { version } from '../../package.json';

export interface RuntimeInfo {
  /** Browser runtime (`web`) or the native OS name (`windows`, `macos`, `linux`). */
  platform: string;
  version: string;
  capabilities: {
    pdfium: boolean;
    sqlite: boolean;
    tray?: boolean;
    updater?: boolean;
  };
}

export interface StylusHardwareStatus {
  tabletHardwareDetected: boolean;
  wintabInstalled: boolean;
  platform: string;
}

const webStylusHardwareStatus: StylusHardwareStatus = {
  tabletHardwareDetected: false,
  wintabInstalled: false,
  platform: 'web',
};

export async function detectStylusHardware(): Promise<StylusHardwareStatus> {
  const nativeWindow = typeof window === 'undefined' ? undefined
    : (window as Window & { __TAURI_INTERNALS__?: unknown });
  if (!nativeWindow?.__TAURI_INTERNALS__) return webStylusHardwareStatus;
  try {
    return await invoke<StylusHardwareStatus>('detect_stylus_hardware');
  } catch {
    return webStylusHardwareStatus;
  }
}

export interface WebPaneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WebPaneAnchor {
  url: string;
  timestampSec?: number;
  scrollY?: number;
}

export type WebPaneAction = 'back' | 'forward' | 'reload';

export interface WebPaneNavigation {
  url: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
}

const webPaneCleanupListeners = new Set<(profileScope?: string) => Promise<void>>();
let webPaneCleanup: Promise<void> | undefined;

export function registerWebPaneCleanup(listener: (profileScope?: string) => Promise<void>): void {
  webPaneCleanupListeners.add(listener);
}

function cleanUpWebPanes(command: 'web_pane_close_all' | 'web_pane_clear_profile', profileScope?: string): Promise<void> {
  const pending = [webPaneCleanup, ...[...webPaneCleanupListeners].map((listener) => listener(profileScope))];
  const cleanup = Promise.allSettled(pending).then(() => command === 'web_pane_close_all'
    ? invoke<void>(command)
    : invoke<void>(command, { profileScope }));
  webPaneCleanup = cleanup;
  return cleanup.finally(() => {
    if (webPaneCleanup === cleanup) webPaneCleanup = undefined;
  });
}

const nativeWebPane = {
  open: (paneId: string, url: string, bounds: WebPaneBounds, onNavigation: (state: WebPaneNavigation) => void,
    profileScope?: string) => {
    const open = () => invoke<void>('web_pane_open', { paneId, url, bounds, onNavigation: new Channel(onNavigation), profileScope });
    return webPaneCleanup ? webPaneCleanup.then(open, open) : open();
  },
  navigate: (paneId: string, url: string) => invoke<void>('web_pane_navigate', { paneId, url }),
  control: (paneId: string, action: WebPaneAction) => invoke<void>('web_pane_navigate', { paneId, action }),
  openExternal: (paneId: string) => invoke<void>('web_pane_open_external', { paneId }),
  setBounds: (paneId: string, bounds: WebPaneBounds) => invoke<void>('web_pane_set_bounds', { paneId, bounds }),
  close: (paneId: string) => invoke<void>('web_pane_close', { paneId }),
  closeAll: () => cleanUpWebPanes('web_pane_close_all'),
  clearProfile: (profileScope?: string) => cleanUpWebPanes('web_pane_clear_profile', profileScope),
  getAnchor: (paneId: string) => invoke<WebPaneAnchor>('web_pane_get_anchor', { paneId }),
  seekAnchor: (paneId: string, anchor: WebPaneAnchor) => invoke<void>('web_pane_seek_anchor', { paneId, anchor }),
  captureRegion: (paneId: string, region?: WebPaneBounds) =>
    invoke<string>('web_pane_capture_region', { paneId, region }),
};

export interface NativeExportResult {
  status: 'saved' | 'cancelled' | 'unsupported';
  path?: string;
}

interface NativeSavedExportResponse {
  path: string;
  filename: string;
  mimeType: string;
  bytes: number;
  saved: boolean;
  cancelled: boolean;
}

const MAX_ANDROID_EXPORT_BYTES = 256 * 1024 * 1024;

export interface RuntimeAdapter {
  readonly webPane?: typeof nativeWebPane;
  readonly platform: 'web' | 'tauri';
  readonly pdfEngine: 'pdfjs' | 'pdfium';
  readonly storageEngine: 'indexeddb' | 'sqlite';
  getRuntimeInfo(): Promise<RuntimeInfo>;
  /** Open from a user gesture and return null if the picker is cancelled. */
  pickPdfFile(includeMedia?: boolean): Promise<File | null>;
  saveExportFile(blob: Blob, filename: string, mimeType?: string): Promise<NativeExportResult>;
  setMinimizeToTray(enabled: boolean): Promise<void>;
  onTraySync(handler: () => void): Promise<() => void>;
}

function readBlobBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const separator = typeof dataUrl === 'string' ? dataUrl.lastIndexOf(',') : -1;
      if (typeof dataUrl !== 'string' || separator < 0) {
        reject(new Error('Failed to encode export data'));
        return;
      }
      resolve(dataUrl.slice(separator + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read export data'));
    reader.readAsDataURL(blob);
  });
}

function pickPdfFile(includeMedia = false): Promise<File | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = [
      'application/pdf', '.pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx', '.inkos',
      '.pptx', '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-powerpoint',
      ...(includeMedia ? ['image/*', 'video/*'] : ['.zip', 'application/zip', 'application/x-zip-compressed']),
    ].join(',');
    input.hidden = true;

    function finish(file: File | null) {
      input.remove();
      resolve(file);
    }

    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => finish(null), { once: true });
    document.body.append(input);
    input.click();
  });
}

export class WebRuntimeAdapter implements RuntimeAdapter {
  readonly platform = 'web';
  readonly pdfEngine = 'pdfjs';
  readonly storageEngine = 'indexeddb';

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return { platform: this.platform, version, capabilities: { pdfium: false, sqlite: false } };
  }

  pickPdfFile(includeMedia?: boolean): Promise<File | null> {
    return pickPdfFile(includeMedia);
  }

  async saveExportFile(_blob: Blob, _filename: string, _mimeType?: string): Promise<NativeExportResult> {
    return { status: 'unsupported' };
  }

  async setMinimizeToTray(_enabled: boolean): Promise<void> {}

  async onTraySync(_handler: () => void): Promise<() => void> {
    return () => undefined;
  }
}

export class TauriRuntimeAdapter implements RuntimeAdapter {
  readonly platform = 'tauri';
  readonly webPane = nativeWebPane;
  private capabilities: RuntimeInfo['capabilities'] = { pdfium: false, sqlite: false };
  private runtimeInfoPromise: Promise<RuntimeInfo> | null = null;

  get pdfEngine(): RuntimeAdapter['pdfEngine'] {
    return this.capabilities.pdfium ? 'pdfium' : 'pdfjs';
  }

  get storageEngine(): RuntimeAdapter['storageEngine'] {
    return this.capabilities.sqlite ? 'sqlite' : 'indexeddb';
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    const info = await invoke<RuntimeInfo>('get_runtime_info');
    this.capabilities = { ...info.capabilities };
    return info;
  }

  pickPdfFile(includeMedia?: boolean): Promise<File | null> {
    // The WebView opens the OS picker and grants access to the selected file.
    return pickPdfFile(includeMedia);
  }

  async saveExportFile(blob: Blob, filename: string, mimeType?: string): Promise<NativeExportResult> {
    this.runtimeInfoPromise ??= this.getRuntimeInfo().catch((error) => {
      this.runtimeInfoPromise = null;
      throw error;
    });
    const info = await this.runtimeInfoPromise;
    if (info.platform !== 'android') {
      return { status: 'unsupported' };
    }

    if (blob.size > MAX_ANDROID_EXPORT_BYTES) {
      throw new Error(`Export payload exceeds maximum size of ${MAX_ANDROID_EXPORT_BYTES} bytes`);
    }

    // Android Tauri sends request bodies as JSON through the WebView message bridge.
    const data = await readBlobBase64(blob);
    const resolvedMime = mimeType || blob.type || 'application/octet-stream';
    const response = await invoke<NativeSavedExportResponse>('plugin:android-export|save_export_file', { data }, {
      headers: {
        'x-file-name': encodeURIComponent(filename),
        'x-mime-type': resolvedMime,
      },
    });
    if (response.cancelled) {
      return { status: 'cancelled' };
    }
    return response.saved ? { status: 'saved', path: response.path } : { status: 'unsupported' };
  }

  setMinimizeToTray(enabled: boolean): Promise<void> {
    return invoke('set_minimize_to_tray', { enabled });
  }

  async onTraySync(handler: () => void): Promise<() => void> {
    const { listen } = await import('@tauri-apps/api/event');
    return listen('inkos://tray-sync', () => handler());
  }
}

export function createRuntimeAdapter(): RuntimeAdapter {
  const nativeWindow = typeof window === 'undefined'
    ? undefined
    : (window as Window & { __TAURI_INTERNALS__?: unknown });

  return nativeWindow?.__TAURI_INTERNALS__ ? new TauriRuntimeAdapter() : new WebRuntimeAdapter();
}

export const runtimeAdapter = createRuntimeAdapter();
