import type { InkOSDB } from '../db/inkDb';
import type { WorkspaceSnapshotPayload } from '../types/ink';
import {
  streamCreateChunkedLocalSafetySnapshot,
  streamDecodeWorkspaceSnapshotChunks,
  streamEncodeWorkspaceSnapshotPayload,
  streamHashWorkspaceSnapshotPayload,
  streamRestoreChunkedLocalSafetySnapshot,
  streamVerifyChunkedLocalSafetySnapshot,
  type ChunkedLocalSafetyManifest,
  type SnapshotStreamRequest,
  type SnapshotStreamResponse,
  type StreamEncodeResult,
} from './snapshotStream';

type ResolveRequest = (response?: SnapshotStreamResponse) => void;
const pending = new Map<number, ResolveRequest>();
let worker: Worker | null | undefined;
let nextId = 0;

function disableWorker(): void {
  worker?.terminate();
  worker = null;
  for (const resolve of pending.values()) resolve(undefined);
  pending.clear();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./snapshotStream.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; response: SnapshotStreamResponse }>) => {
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

async function postRequest(request: SnapshotStreamRequest): Promise<SnapshotStreamResponse | undefined> {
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

export async function encodeWorkspaceSnapshotInWorker(payload: WorkspaceSnapshotPayload): Promise<StreamEncodeResult> {
  const response = await postRequest({ kind: 'encode-workspace', payload });
  if (response?.kind === 'encode-workspace') return response.result;
  return streamEncodeWorkspaceSnapshotPayload(payload, { collectChunks: true, yieldBetweenChunks: true });
}

export async function hashWorkspaceSnapshotInWorker(payload: WorkspaceSnapshotPayload): Promise<string> {
  const response = await postRequest({ kind: 'hash-workspace', payload });
  if (response?.kind === 'hash-workspace') return response.contentHash;
  return streamHashWorkspaceSnapshotPayload(payload, { yieldBetweenChunks: true });
}

export async function decodeWorkspaceSnapshotInWorker(chunks: Uint8Array<ArrayBuffer>[]): Promise<WorkspaceSnapshotPayload> {
  const response = await postRequest({ kind: 'decode-workspace', chunks });
  if (response?.kind === 'decode-workspace') return response.payload;
  return streamDecodeWorkspaceSnapshotChunks(chunks, { yieldBetweenChunks: true });
}

export async function createSafetyCheckpointInWorker(
  db: InkOSDB,
  options: { id: string; createdAt: number; transitionKey: string; maxCheckpoints: number },
): Promise<{ manifest: ChunkedLocalSafetyManifest; latest: Array<{ id: string; createdAt: number; transitionKey: string }>; concurrentId?: string } | undefined> {
  const response = await postRequest({
    kind: 'create-safety-checkpoint',
    dbName: db.name,
    ...options,
  });
  if (response?.kind === 'create-safety-checkpoint') return response.result;
  return streamCreateChunkedLocalSafetySnapshot(db, { ...options, yieldBetweenChunks: true });
}

export async function verifySafetyCheckpointInWorker(
  db: InkOSDB,
  manifest: ChunkedLocalSafetyManifest,
): Promise<boolean> {
  const response = await postRequest({
    kind: 'verify-safety-checkpoint',
    dbName: db.name,
    manifest,
  });
  if (response?.kind === 'verify-safety-checkpoint') return response.valid;
  return streamVerifyChunkedLocalSafetySnapshot(db, manifest, { yieldBetweenChunks: true });
}

export async function restoreSafetyCheckpointInWorker(
  db: InkOSDB,
  manifest: ChunkedLocalSafetyManifest,
): Promise<void> {
  const response = await postRequest({
    kind: 'restore-safety-checkpoint',
    dbName: db.name,
    manifest,
  });
  if (response?.kind === 'restore-safety-checkpoint') return;
  await streamRestoreChunkedLocalSafetySnapshot(db, manifest, { yieldBetweenChunks: true });
}
