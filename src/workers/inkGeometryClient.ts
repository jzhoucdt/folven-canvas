import type { Stroke } from '../types/ink';
import { performGeometryRequest, prepareStrokeGeometry } from './inkGeometry';
import { toPlainStroke } from '../engine/compactStrokeStore';
import type { GeometryRequest, GeometryResponse, OcrClusterGeometry, PreparedStrokeGeometry, PrepareStrokeOptions } from './inkGeometry';

export { geometryZoomBucket, prepareStrokeGeometry, strokeGeometryZoomBucket } from './inkGeometry';
export type { PreparedStrokeGeometry } from './inkGeometry';

type ResolveRequest = (response?: GeometryResponse) => void;
const pending = new Map<number, ResolveRequest>();
let worker: Worker | null | undefined;
let nextId = 0;

function disableWorker(): void {
  worker?.terminate();
  worker = null;
  for (const resolve of pending.values()) resolve();
  pending.clear();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./inkGeometry.worker.ts', import.meta.url));
    worker.onmessage = ({ data }: MessageEvent<{ id: number; response: GeometryResponse }>) => {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data.response);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      disableWorker();
    };
    worker.onmessageerror = disableWorker;
  } catch {
    disableWorker();
    return null;
  }
  return worker;
}

async function postRequest(request: GeometryRequest): Promise<GeometryResponse | undefined> {
  const background = getWorker();
  if (!background) return undefined;
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    try {
      background.postMessage({ id, request });
    } catch {
      pending.delete(id);
      resolve(undefined);
    }
  });
}

export async function prepareStrokeGeometryBatch(strokes: readonly Stroke[], zoom: number, options?: PrepareStrokeOptions): Promise<PreparedStrokeGeometry[]> {
  if (!strokes.length) return [];
  const response = await postRequest({ kind: 'prepare', strokes: strokes.map(toPlainStroke), zoom, options });
  return response?.kind === 'prepare' ? response.geometry : strokes.map((stroke) => prepareStrokeGeometry(stroke, zoom, options));
}

export async function assignDirtyClustersInWorker(geometry: OcrClusterGeometry, signal: AbortSignal): Promise<Stroke['cluster_id'][] | undefined> {
  if (!geometry.colorIndexes.length) return [];
  if (signal.aborted) return undefined;
  const request = { kind: 'cluster', geometry } satisfies GeometryRequest;
  const canFallback = geometry.colorIndexes.length <= 256;
  let background: Worker | undefined;
  try {
    // OCR can take much longer than preparing a visible ink tile. It has its own cancellable worker.
    background = typeof Worker === 'undefined' ? undefined : new Worker(new URL('./inkGeometry.worker.ts', import.meta.url));
  } catch {
    // A small region can still be recognized without worker support.
  }
  if (background) {
    const worker = background;
    const result = await new Promise<Stroke['cluster_id'][] | undefined>((resolve) => {
      const finish = (clusterIds?: Stroke['cluster_id'][]) => {
        signal.removeEventListener('abort', abort);
        worker.terminate();
        resolve(clusterIds);
      };
      const abort = () => finish();
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<{ response: GeometryResponse }>) => {
        finish(data.response.kind === 'cluster' ? data.response.clusterIds : undefined);
      };
      worker.onerror = (event) => { event.preventDefault(); finish(); };
      worker.onmessageerror = abort;
      try {
        worker.postMessage({ id: 0, request }, canFallback ? [] : [geometry.metrics.buffer, geometry.colorIndexes.buffer]);
      } catch {
        finish();
      }
    });
    if (result || signal.aborted) return result;
  }
  // Keep the fallback bounded so a failed worker cannot move a large clustering job onto the UI thread.
  if (!canFallback) return undefined;
  const result = performGeometryRequest(request);
  return result.kind === 'cluster' ? result.clusterIds : undefined;
}
