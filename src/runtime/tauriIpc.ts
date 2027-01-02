import * as tauriCore from '@tauri-apps/api/core';
import type { Channel, InvokeOptions } from '@tauri-apps/api/core';
import * as tauriEvent from '@tauri-apps/api/event';
import type { UnlistenFn } from '@tauri-apps/api/event';
import type {
  RuntimeInfo,
  StylusHardwareStatus,
  WebPaneAction,
  WebPaneAnchor,
  WebPaneBounds,
  WebPaneNavigation,
} from './adapter';
import type {
  DesktopUpdateCheckResult,
  DesktopUpdaterConfig,
  UpdateInstallProgress,
} from './appUpdater';
import type { HostMemoryInfo } from './hostMemoryTier';

export type SidecarOcrEngine = 'rapidocr' | 'pix2text' | 'rapid-latex-ocr' | 'auto';
export type SidecarOcrMode = 'auto' | 'formula' | 'text';
export type SidecarMathEvalStatus =
  | 'ok'
  | 'unsolvable'
  | 'timeout'
  | 'syntax_error'
  | 'uncomputable'
  | 'parse_error'
  | 'exact'
  | 'numeric'
  | 'symbolic';

export interface SidecarMathEvalResult {
  exact?: string | null;
  numeric?: string | null;
  latex?: string | null;
  approximate?: boolean;
  evalStatus?: SidecarMathEvalStatus;
  evalError?: string | null;
}

export interface SidecarOcrRequest {
  clusterId: string;
  engine: SidecarOcrEngine;
  imageBase64: string;
  mode?: SidecarOcrMode;
  evaluate?: boolean;
}

export interface SidecarOcrResponse {
  clusterId: string;
  engine?: SidecarOcrEngine;
  text: string;
  latex?: string | null;
  available?: boolean;
  detail?: string | null;
  evaluated?: SidecarMathEvalResult | Record<string, unknown> | null;
  evalStatus?: SidecarMathEvalStatus;
  evalError?: string | null;
}

export interface RegisterDirectStreamRequest {
  docId?: string;
  url: string;
  headers: Record<string, string>;
  filename: string;
  size?: number;
  contentType?: string;
  expiresAt?: number;
}

export interface RegisteredDirectStream {
  streamId: string;
  localUrl: string;
  expiresAt?: number | null;
}

export interface StagedNativeSelectionDrag {
  stagedId: string;
  path: string;
}

export interface StartNativeSelectionDragRequest {
  stagedId?: string;
  pngBase64?: string;
  pointerType?: 'mouse' | 'pen' | 'touch';
  originScreenX?: number;
  originScreenY?: number;
  originClientX?: number;
  originClientY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  dpr?: number;
}

export interface DropScreenPoint {
  screenX: number;
  screenY: number;
}

export interface NativeSelectionDragResponse extends Partial<DropScreenPoint> {
  status: 'dropped' | 'cancelled' | 'released' | 'busy' | 'unsupported';
  path?: string;
  dropEffect?: number;
  stagedId?: string;
  overWebPane?: boolean;
}

export interface BeginPointerDragPreviewRequest {
  stagedId?: string;
  pngBase64?: string;
  clientX: number;
  clientY: number;
  originClientX?: number;
  originClientY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  dpr?: number;
}

export interface MovePointerDragPreviewArgs {
  clientX: number;
  clientY: number;
  viewportWidth?: number;
  viewportHeight?: number;
  dpr?: number;
}

export interface NativeSavedExportResponse {
  path: string;
  filename: string;
  mimeType: string;
  bytes: number;
  saved: boolean;
  cancelled: boolean;
}

export interface TauriCommandMap {
  take_pending_deep_link: { args: undefined; result: string | null };
  exit_app: { args: undefined; result: void };
  acknowledge_app_close_request: { args: undefined; result: void };
  get_runtime_info: { args: undefined; result: RuntimeInfo };
  get_host_memory_info: { args: undefined; result: HostMemoryInfo };
  detect_stylus_hardware: { args: undefined; result: StylusHardwareStatus };
  set_minimize_to_tray: { args: { enabled: boolean }; result: void };
  open_external_url: { args: { url: string }; result: void };
  open_suite_desktop_url: { args: { url: string }; result: void };
  register_direct_stream: { args: { request: RegisterDirectStreamRequest }; result: RegisteredDirectStream };
  unregister_direct_stream: { args: { streamId: string }; result: void };
  start_native_selection_drag: { args: { requestId: string; request: StartNativeSelectionDragRequest }; result: NativeSelectionDragResponse };
  cancel_native_selection_drag: { args: { requestId: string }; result: void };
  stage_native_selection_drag: { args: { pngBase64: string }; result: StagedNativeSelectionDrag };
  begin_pointer_drag_preview: { args: { request: BeginPointerDragPreviewRequest }; result: void };
  move_pointer_drag_preview: { args: MovePointerDragPreviewArgs; result: void };
  end_pointer_drag_preview: { args: MovePointerDragPreviewArgs | undefined; result: DropScreenPoint | null };
  copy_drag_png_to_clipboard: { args: { stagedId: string }; result: void };
  web_pane_open: {
    args: {
      paneId: string;
      url: string;
      bounds: WebPaneBounds;
      onNavigation: Channel<WebPaneNavigation>;
      profileScope?: string;
    };
    result: void;
  };
  web_pane_navigate: {
    args: { paneId: string; url?: string; action?: WebPaneAction };
    result: void;
  };
  web_pane_open_external: { args: { paneId: string }; result: void };
  web_pane_set_bounds: { args: { paneId: string; bounds: WebPaneBounds }; result: void };
  web_pane_close: { args: { paneId: string }; result: void };
  web_pane_close_all: { args: undefined; result: void };
  web_pane_clear_profile: { args: { profileScope?: string }; result: void };
  web_pane_get_anchor: { args: { paneId: string }; result: WebPaneAnchor };
  web_pane_seek_anchor: { args: { paneId: string; anchor: WebPaneAnchor }; result: void };
  web_pane_capture_region: { args: { paneId: string; region?: WebPaneBounds }; result: string };
  drop_png_into_web_pane: {
    args: { label: string; stagedId: string; localX: number; localY: number };
    result: void;
  };
  drop_png_into_any_web_pane_at_cursor: {
    args: { stagedId: string; screenX?: number; screenY?: number };
    result: boolean;
  };
  run_local_ocr_cluster: { args: { request: SidecarOcrRequest }; result: SidecarOcrResponse };
  get_updater_config: { args: undefined; result: DesktopUpdaterConfig };
  check_for_update: { args: { endpoint?: string }; result: DesktopUpdateCheckResult };
  download_update: {
    args: { endpoint?: string };
    result: { status: 'ready' | 'up-to-date'; version?: string | null };
  };
  apply_downloaded_update: {
    args: { endpoint?: string; version?: string };
    result: 'up-to-date' | 'restarting' | null;
  };
  install_update: {
    args: { endpoint?: string; version?: string };
    result: 'up-to-date' | 'restarting' | null;
  };
  'plugin:android-export|save_export_file': {
    args: { data: string };
    result: NativeSavedExportResponse;
  };
}

export type TauriCommandName = keyof TauriCommandMap;

export const TAURI_COMMANDS = {
  take_pending_deep_link: true,
  exit_app: true,
  acknowledge_app_close_request: true,
  get_runtime_info: true,
  get_host_memory_info: true,
  detect_stylus_hardware: true,
  set_minimize_to_tray: true,
  open_external_url: true,
  open_suite_desktop_url: true,
  register_direct_stream: true,
  unregister_direct_stream: true,
  start_native_selection_drag: true,
  cancel_native_selection_drag: true,
  stage_native_selection_drag: true,
  begin_pointer_drag_preview: true,
  move_pointer_drag_preview: true,
  end_pointer_drag_preview: true,
  copy_drag_png_to_clipboard: true,
  web_pane_open: true,
  web_pane_navigate: true,
  web_pane_open_external: true,
  web_pane_set_bounds: true,
  web_pane_close: true,
  web_pane_close_all: true,
  web_pane_clear_profile: true,
  web_pane_get_anchor: true,
  web_pane_seek_anchor: true,
  web_pane_capture_region: true,
  drop_png_into_web_pane: true,
  drop_png_into_any_web_pane_at_cursor: true,
  run_local_ocr_cluster: true,
  get_updater_config: true,
  check_for_update: true,
  download_update: true,
  apply_downloaded_update: true,
  install_update: true,
  'plugin:android-export|save_export_file': true,
} as const satisfies Record<TauriCommandName, true>;

export interface TauriEventMap {
  'inkos://deep-link': string;
  'inkos://tray-sync': undefined;
  'inkos://updater-progress': UpdateInstallProgress;
  'inkos://native-selection-drag-state': boolean;
  'app-close-requested': undefined;
}

export type TauriEventName = keyof TauriEventMap;

export const TAURI_EVENTS = {
  'inkos://deep-link': true,
  'inkos://tray-sync': true,
  'inkos://updater-progress': true,
  'inkos://native-selection-drag-state': true,
  'app-close-requested': true,
} as const satisfies Record<TauriEventName, true>;

/** Single runtime detection boundary backed by `@tauri-apps/api/core`'s `isTauri()`. */
export function isTauriRuntime(): boolean {
  try {
    return typeof tauriCore.isTauri === 'function' ? tauriCore.isTauri() : false;
  } catch {
    return false;
  }
}

export function createTauriChannel<T>(onMessage: (message: T) => void): Channel<T> {
  return new tauriCore.Channel<T>(onMessage);
}

export function invokeTauri<K extends TauriCommandName>(
  command: K,
  ...args: [TauriCommandMap[K]['args']] extends [undefined]
    ? [args?: undefined, options?: InvokeOptions]
    : undefined extends TauriCommandMap[K]['args']
      ? [args?: Exclude<TauriCommandMap[K]['args'], undefined>, options?: InvokeOptions]
      : [args: TauriCommandMap[K]['args'], options?: InvokeOptions]
): Promise<TauriCommandMap[K]['result']> {
  const [payload, options] = args;
  if (options !== undefined) {
    return tauriCore.invoke<TauriCommandMap[K]['result']>(
      command,
      payload as Record<string, unknown> | undefined,
      options,
    );
  }
  return payload !== undefined
    ? tauriCore.invoke<TauriCommandMap[K]['result']>(command, payload as Record<string, unknown>)
    : tauriCore.invoke<TauriCommandMap[K]['result']>(command);
}

export function listenTauriEvent<K extends TauriEventName>(
  event: K,
  handler: (payload: TauriEventMap[K]) => unknown,
): Promise<UnlistenFn> {
  return tauriEvent.listen<TauriEventMap[K]>(event, (received) => handler(received.payload));
}

export async function listenCurrentWindowEvent<K extends TauriEventName>(
  event: K,
  handler: (payload: TauriEventMap[K]) => unknown,
): Promise<UnlistenFn> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().listen<TauriEventMap[K]>(event, (received) => handler(received.payload));
}
