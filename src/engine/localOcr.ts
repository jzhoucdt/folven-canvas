import { suiteConfig } from '../config/suiteConfig';
import { healTauriServerUrl, isTauriLocalOrigin } from '../config/tauriOrigin';
import { invokeTauri, isTauriRuntime } from '../runtime/tauriIpc';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { getGuestSyncAccount, isSameTrustedOrigin, type ShareAuthHeaders } from '../sync/syncClient';
import type { BBox, Stroke, WorkspaceSettings } from '../types/ink';
import { guestMathServiceNotice } from './mathNotes';
import { strokePaths } from './spatialIndex';

export type OcrEngine = 'rapidocr' | 'pix2text' | 'rapid-latex-ocr' | 'auto';
export type OcrMode = 'auto' | 'formula' | 'text';
export type MathEvalStatus = 'ok' | 'unsolvable' | 'timeout' | 'syntax_error' | 'uncomputable' | 'parse_error' | 'exact' | 'numeric' | 'symbolic';

export interface MathEvalResult {
  exact?: string | null;
  numeric?: string | null;
  latex?: string | null;
  approximate?: boolean;
  evalStatus?: MathEvalStatus;
  evalError?: string | null;
}

export interface OcrCluster {
  clusterId: string;
  strokes: readonly Stroke[];
}

export interface OcrPayload {
  clusterId: string;
  engine?: OcrEngine;
  text: string;
  latex?: string | null;
  available?: boolean;
  detail?: string | null;
  evaluated?: MathEvalResult | Record<string, unknown> | null;
  evalStatus?: MathEvalStatus;
  evalError?: string | null;
}

export interface OcrTranscription extends OcrPayload {
  provider: 'tauri-sidecar' | 'web-backend' | 'heuristic';
}

export interface OcrProvider {
  recognize(cluster: OcrCluster, signal?: AbortSignal): Promise<OcrTranscription>;
}

interface LocalOcrOptions {
  engine: OcrEngine;
  mode?: OcrMode;
  /** Optional self-hosted server base URL or OCR endpoint. */
  backendUrl?: string;
  authToken?: string;
  trustedServerUrl?: string;
  shareHeaders?: ShareAuthHeaders;
  evaluate?: boolean;
  rejectUpstreamFailures?: boolean;
}

export interface OcrRequest {
  clusterId: string;
  engine: OcrEngine;
  imageBase64: string;
  mode?: OcrMode;
  evaluate?: boolean;
}

export function ocrStrokeWidth(brushSize: number, scale = 1): number {
  return Math.min(5.5, Math.max(1.85, brushSize * scale));
}

export function ocrInkColor(color?: string): string {
  const value = color?.trim();
  if (!value) return '#000000';
  let channels: [number, number, number] | undefined;
  const hex = value.match(/^#([\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i)?.[1];
  if (hex) {
    const expanded = hex.length <= 4 ? [...hex].map((digit) => digit.repeat(2)).join('') : hex;
    channels = [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16)) as [number, number, number];
  } else {
    const rgb = value.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i);
    if (rgb) channels = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  if (!channels) return value;
  const linear = channels.map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  const luminance = linear.reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  if (luminance <= 0.78) return value;
  const factor = 0.42 / luminance;
  const darkened = linear.map((channel) => {
    const normalized = channel * factor;
    const srgb = normalized <= 0.0031308 ? normalized * 12.92 : 1.055 * normalized ** (1 / 2.4) - 0.055;
    return Math.round(srgb * 255);
  });
  return `rgb(${darkened.join(' ')})`;
}

export function renderCluster(strokes: readonly Stroke[]): string | undefined {
  if (typeof document === 'undefined') return;
  const ink = strokes.filter(({ brush }) => brush.kind !== 'eraser' && brush.kind !== 'highlighter');
  if (!ink.length) return;
  const bounds = ink.reduce<BBox>((box, { bbox }) => ({
    minX: Math.min(box.minX, bbox.minX), minY: Math.min(box.minY, bbox.minY),
    maxX: Math.max(box.maxX, bbox.maxX), maxY: Math.max(box.maxY, bbox.maxY),
  }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  if (!Object.values(bounds).every(Number.isFinite)) return;

  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  const heights = ink.map(({ bbox }) => bbox.maxY - bbox.minY).filter((value) => value >= 6);
  const fallbackHeights = ink.map(({ bbox }) => Math.max(bbox.maxY - bbox.minY, bbox.maxX - bbox.minX))
    .filter((value) => value > 0);
  const sortedHeights = heights.length ? heights.sort((a, b) => a - b) : fallbackHeights.sort((a, b) => a - b);
  const middle = Math.floor(sortedHeights.length / 2);
  const hMed = sortedHeights.length
    ? (sortedHeights.length % 2 ? sortedHeights[middle] : (sortedHeights[middle - 1] + sortedHeights[middle]) / 2)
    : 18;
  const maxSize = 2048;
  const padding = 22;
  const baseScale = Math.min(3.5, Math.max(2.2, 120 / Math.max(hMed, Math.min(height, 2.5 * hMed))));
  const scale = Math.min(baseScale, (maxSize - 2 * padding) / Math.max(width, height));
  if (!Number.isFinite(scale) || scale <= 0) return;
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(maxSize, Math.ceil(width * scale) + padding * 2);
  canvas.height = Math.min(maxSize, Math.ceil(height * scale) + padding * 2);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, padding, padding);
    ctx.translate(-bounds.minX, -bounds.minY);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const stroke of ink) {
      const color = ocrInkColor(stroke.brush.color);
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      const pixelWidth = ocrStrokeWidth(stroke.brush.size, scale);
      const brushSize = pixelWidth / scale;
      ctx.lineWidth = brushSize;
      for (const [first, ...rest] of strokePaths(stroke)) {
        if (!first) continue;
        ctx.beginPath();
        if (!rest.some(({ x, y }) => x !== first.x || y !== first.y)) {
          ctx.arc(first.x, first.y, brushSize / 2, 0, 2 * Math.PI);
          ctx.fill();
          continue;
        }
        ctx.moveTo(first.x, first.y);
        for (const point of rest) ctx.lineTo(point.x, point.y);
        ctx.stroke();
      }
    }
    return canvas.toDataURL('image/png').split(',')[1];
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function straightSegment(stroke: Stroke) {
  if (stroke.snappedShape && stroke.snappedShape.kind !== 'line') return;
  const points = stroke.snappedShape?.points ?? stroke.points;
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length < 6 || points.some(({ x, y }) => Math.abs((x - start.x) * dy - (y - start.y) * dx) > length ** 2 * 0.09)) return;
  const ratio = Math.max(Math.abs(dx), Math.abs(dy)) / length;
  if (ratio < 0.99) return;
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, length, horizontal: Math.abs(dx) > Math.abs(dy) };
}

function heuristic({ clusterId, strokes }: OcrCluster): OcrTranscription {
  const [first, second, ...rest] = strokes.filter(({ brush }) => brush.kind !== 'highlighter' && brush.kind !== 'eraser');
  const a = first && straightSegment(first);
  const b = second && straightSegment(second);
  let text = '';
  if (!rest.length && a && b) {
    const width = Math.max(a.length, b.length);
    const lengthRatio = Math.min(a.length, b.length) / width;
    const yDistance = Math.abs(a.y - b.y) / width;
    const centered = Math.abs(a.x - b.x) < width * 0.18;
    if (centered && lengthRatio > 0.65) {
      if (a.horizontal && b.horizontal && yDistance > 0.12 && yDistance < 0.65) text = '=';
      if (a.horizontal !== b.horizontal && yDistance < 0.18) text = '+';
    }
  }
  return { clusterId, provider: 'heuristic', text };
}

export function parseOcrPayload(value: unknown, clusterId: string): OcrPayload {
  if (!value || typeof value !== 'object' || !('clusterId' in value) || value.clusterId !== clusterId ||
      !('text' in value) || typeof value.text !== 'string' ||
      ('latex' in value && value.latex != null && typeof value.latex !== 'string')) {
    throw new Error('Invalid OCR response');
  }
  const fields = value as Record<string, unknown>;
  return {
    clusterId,
    engine: 'engine' in fields && typeof fields.engine === 'string'
      ? fields.engine as OcrEngine
      : undefined,
    text: (fields.text as string).trim(),
    latex: 'latex' in fields
      ? typeof fields.latex === 'string' ? fields.latex.trim() : fields.latex === null ? null : undefined
      : undefined,
    available: 'available' in fields && typeof fields.available === 'boolean' ? fields.available : undefined,
    detail: 'detail' in fields && (typeof fields.detail === 'string' || fields.detail === null)
      ? fields.detail as string | null
      : undefined,
    evaluated: 'evaluated' in fields ? (fields.evaluated as MathEvalResult | Record<string, unknown> | null) : undefined,
    evalStatus: 'evalStatus' in fields && typeof fields.evalStatus === 'string'
      ? (fields.evalStatus as MathEvalStatus)
      : undefined,
    evalError: 'evalError' in fields ? (fields.evalError as string | null) : undefined,
  };
}

const ocrPath = '/api/ocr';
const mathEvalPath = '/api/math/eval';
const loopbackMathEndpoint = `http://127.0.0.1:8765${mathEvalPath}`;
const sidecarRetryDelayMs = 5 * 60_000;
const sidecarRetryAt = new Map<OcrEngine, number>();

export function resetLocalOcrProviderState(): void {
  sidecarRetryAt.clear();
}
const isRootRelative = (url: string) => /^\/(?![\/\\])/.test(url);
const isLocalHostname = (hostname: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

type WorkspaceOcrSettings = Pick<WorkspaceSettings, 'serverUrl' | 'authToken'> & { ocrBackendUrl?: string };

function localWebBackend(): boolean {
  if (typeof window === 'undefined' || isTauriRuntime() || isTauriLocalOrigin(window.location.href)) return false;
  const { hostname, protocol } = window.location;
  return ['http:', 'https:'].includes(protocol) && (import.meta.env.DEV || isLocalHostname(hostname));
}

function configuredOcrUrl(ocrBackendUrl: string | undefined): string | undefined {
  return ocrBackendUrl?.trim() || (import.meta.env.VITE_INKOS_OCR_URL as string | undefined)?.trim();
}

function normalizeBackendUrl(rawUrl: string): string {
  if (isRootRelative(rawUrl) || /^[a-z][a-z\d+.-]*:\/\//i.test(rawUrl)) return rawUrl;
  if (/^[a-z][a-z\d+.-]*:/i.test(rawUrl) && !/^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\]):/i.test(rawUrl)) {
    return rawUrl;
  }
  const scheme = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl) ? 'http://' : 'https://';
  return `${scheme}${rawUrl}`;
}

function serviceEndpoint(backendUrl: string | undefined, servicePath: string, base?: string): URL | undefined {
  const raw = backendUrl?.trim();
  if (!raw) return;
  const url = normalizeBackendUrl(raw);
  let endpoint: URL;
  try {
    endpoint = new URL(url, isRootRelative(url)
      ? (base ?? (typeof window !== 'undefined' ? window.location.origin : undefined))
      : undefined);
  } catch {
    return;
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || isTauriLocalOrigin(endpoint)) return;
  let path = endpoint.pathname.replace(/\/+$/, '');
  if (servicePath === mathEvalPath && path.endsWith(ocrPath)) path = path.slice(0, -ocrPath.length);
  endpoint.pathname = path.endsWith(servicePath) ? path : `${path}${servicePath}`;
  endpoint.hash = '';
  return endpoint;
}

function sameOriginToken({ serverUrl, authToken }: WorkspaceOcrSettings, endpoint: URL): string | undefined {
  return serviceEndpoint(serverUrl, ocrPath)?.origin === endpoint.origin ? authToken.trim() || undefined : undefined;
}

export function isGuestMathAvailable(headers?: ShareAuthHeaders): boolean {
  const room = useCollabStore.getState();
  return room.mode === 'guest' && room.allowMathOcr && room.connectionStatus !== 'closed'
    && (!headers || (headers['X-InkOS-Share-Token'] === room.shareToken
      && (headers['X-InkOS-Share-Session'] ?? null) === (room.shareSessionToken ?? null)))
    && (room.mathServiceNotice?.retryAt ?? 0) <= Date.now();
}

export function reportGuestMathServiceResponse(response: Response, shareHeaders: ShareAuthHeaders): void {
  const current = getGuestShareAuthHeaders();
  if (!current || current['X-InkOS-Share-Token'] !== shareHeaders['X-InkOS-Share-Token']
    || current['X-InkOS-Share-Session'] !== shareHeaders['X-InkOS-Share-Session']) return;
  const notice = guestMathServiceNotice(response.status, response.headers.get('Retry-After'));
  if (notice) useCollabStore.setState({ mathServiceNotice: notice });
}

function resolveGuestMathAuth(endpoint: URL, settings?: WorkspaceOcrSettings): { authToken?: string; trustedServerUrl?: string } {
  const candidates: Array<{ serverUrl?: string; authToken?: string } | undefined> = [settings, getGuestSyncAccount()];
  for (const candidate of candidates) {
    const token = candidate?.authToken?.trim();
    if (!token) continue;
    const trustedServerUrl = candidate?.serverUrl?.trim() || (typeof window !== 'undefined' ? window.location.origin : undefined);
    if (trustedServerUrl && isSameTrustedOrigin(endpoint.href, trustedServerUrl)) {
      return { authToken: token, trustedServerUrl };
    }
  }
  return {};
}

function guestMathEndpoint(
  path: string,
  settings?: WorkspaceOcrSettings,
): Pick<LocalOcrOptions, 'backendUrl' | 'authToken' | 'trustedServerUrl' | 'shareHeaders'> {
  const { serverUrl } = useCollabStore.getState();
  if (!isGuestMathAvailable()) return {};
  const endpoint = serviceEndpoint(serverUrl, path);
  const shareHeaders = getGuestShareAuthHeaders();
  if (!endpoint || !shareHeaders) return {};
  const auth = resolveGuestMathAuth(endpoint, settings);
  return { backendUrl: endpoint.href, shareHeaders, ...auth };
}

export function getWorkspaceOcrBackend(
  settings: WorkspaceOcrSettings,
): Pick<LocalOcrOptions, 'backendUrl' | 'authToken' | 'trustedServerUrl' | 'shareHeaders'> {
  if (useCollabStore.getState().mode === 'guest') return guestMathEndpoint(ocrPath, settings);
  const serverUrl = healTauriServerUrl(settings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
  const endpoint = serviceEndpoint(configuredOcrUrl(settings.ocrBackendUrl), ocrPath) ?? serviceEndpoint(serverUrl, ocrPath);
  if (!endpoint) return localWebBackend() ? { backendUrl: ocrPath } : {};
  return { backendUrl: endpoint.href, authToken: sameOriginToken({ ...settings, serverUrl }, endpoint) };
}

export function getWorkspaceMathEvalEndpoints(settings: WorkspaceOcrSettings): {
  endpoints: string[]; authToken?: string; trustedServerUrl?: string; shareHeaders?: ShareAuthHeaders;
} {
  if (useCollabStore.getState().mode === 'guest') {
    const { backendUrl, shareHeaders, authToken, trustedServerUrl } = guestMathEndpoint(mathEvalPath, settings);
    return backendUrl ? { endpoints: [backendUrl], shareHeaders, ...(authToken ? { authToken, trustedServerUrl } : {}) } : { endpoints: [] };
  }
  const noBrowser = typeof window === 'undefined';
  const serverUrl = healTauriServerUrl(settings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
  const proxy = localWebBackend() || (noBrowser && import.meta.env.DEV) ? mathEvalPath : undefined;
  const configured = [configuredOcrUrl(settings.ocrBackendUrl), proxy, serverUrl.trim()]
    .flatMap((url) => {
      const endpoint = serviceEndpoint(url, mathEvalPath, noBrowser ? 'http://localhost' : undefined);
      return url && endpoint ? [{ endpoint, relative: isRootRelative(url) }] : [];
    })[0];
  if (!configured) return { endpoints: isTauriRuntime() ? [loopbackMathEndpoint] : [] };
  const { endpoint, relative } = configured;
  const endpoints = [relative ? `${endpoint.pathname}${endpoint.search}` : endpoint.href];
  if ((relative || isLocalHostname(endpoint.hostname)) && endpoint.href !== loopbackMathEndpoint) endpoints.push(loopbackMathEndpoint);
  return { endpoints, authToken: relative && noBrowser ? undefined : sameOriginToken({ ...settings, serverUrl }, endpoint) };
}

function availablePayload(result: unknown, clusterId: string, rejectUnavailable = false): OcrPayload | undefined {
  if (result && typeof result === 'object' && 'available' in result && result.available === false) {
    if (rejectUnavailable) {
      throw new Error('detail' in result && typeof result.detail === 'string' ? result.detail : 'OCR service unavailable');
    }
    return;
  }
  const payload = parseOcrPayload(result, clusterId);
  if (payload.text.trim() || payload.latex?.trim()) return payload;
}

export function createLocalOcrProvider(options: LocalOcrOptions): OcrProvider {
  const { shareHeaders } = options;
  const native = !shareHeaders && useCollabStore.getState().mode !== 'guest' && isTauriRuntime();
  return {
    async recognize(cluster, signal) {
      signal?.throwIfAborted();
      try {
        if (shareHeaders ? !isGuestMathAvailable(shareHeaders) : useCollabStore.getState().mode === 'guest') return heuristic(cluster);
        const backendUrl = shareHeaders ? useCollabStore.getState().serverUrl : options.backendUrl;
        const endpoint = serviceEndpoint(backendUrl, ocrPath);
        if (!native && !endpoint) return heuristic(cluster);
        const imageBase64 = renderCluster(cluster.strokes);
        if (!imageBase64) return heuristic(cluster);
        const request: OcrRequest = {
          clusterId: cluster.clusterId, engine: options.engine, imageBase64,
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.evaluate ? { evaluate: true } : {}),
        };
        if (native && (!endpoint || Date.now() >= (sidecarRetryAt.get(options.engine) ?? 0))) {
          try {
            const result = await invokeTauri('run_local_ocr_cluster', { request });
            signal?.throwIfAborted();
            const payload = availablePayload(result, cluster.clusterId, options.rejectUpstreamFailures && !endpoint);
            if (payload) {
              sidecarRetryAt.delete(options.engine);
              return { ...payload, provider: 'tauri-sidecar' };
            }
          } catch (error) {
            signal?.throwIfAborted();
            if (options.rejectUpstreamFailures && !endpoint) throw error;
          }
          if (endpoint) sidecarRetryAt.set(options.engine, Date.now() + sidecarRetryDelayMs);
        }
        if (endpoint) {
          const headers = new Headers({ ...shareHeaders });
          headers.set('Content-Type', 'application/json');
          const authToken = options.authToken?.trim();
          if (authToken && (!shareHeaders || (options.trustedServerUrl && isSameTrustedOrigin(endpoint.href, options.trustedServerUrl)))) {
            headers.set('Authorization', `Bearer ${authToken}`);
          }
          const timeout = AbortSignal.timeout(30_000);
          const response = await fetch(endpoint, {
            method: 'POST', body: JSON.stringify(request), headers, credentials: 'omit', redirect: 'error',
            cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            ...(shareHeaders ? { referrerPolicy: 'no-referrer' } : {}),
          });
          if (shareHeaders && !response.ok) reportGuestMathServiceResponse(response, shareHeaders);
          if (!response.ok) throw new Error(`OCR request failed (${response.status})`);
          const result: unknown = await response.json();
          signal?.throwIfAborted();
          const payload = availablePayload(result, cluster.clusterId, options.rejectUpstreamFailures);
          if (payload) return { ...payload, provider: 'web-backend' };
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (options.rejectUpstreamFailures) throw error;
      }
      return heuristic(cluster);
    },
  };
}
