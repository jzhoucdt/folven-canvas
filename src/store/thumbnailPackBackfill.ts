import {
  accountCacheBlocked, accountSessionGeneration, filterAccountDocuments, subscribeAccountWorkInvalidation,
} from '../db/accountSessionGuard';
import { inkDb, personalInkDb, type CachedDocument, type InkOSDB, type SourceBlob } from '../db/inkDb';
import { generateThumbnailPacks } from '../pdf/thumbnailPackImport';
import { waitForThumbnailWorkIdle, yieldThumbnailWork } from '../runtime/thumbnailWorkIdle';
import type { InkDocument } from '../types/ink';
import { useCollabStore } from './collabStore';
import { useInkStore } from './useInkStore';

export const THUMBNAIL_PACK_BACKFILL_STARTUP_DELAY_MS = 20_000;
const CACHE_SETTLE_DELAY_MS = 1_000;
const BATCH_YIELD_MS = 25;

type BackfillTarget = { docId?: string; pdfSha256?: string; docIds?: readonly string[] };
type BackfillOptions = { delayMs?: number; db?: InkOSDB; betweenPdfYieldMs?: number };
type Request = { type: 'scan' } | { type: 'doc' | 'hash'; value: string };
type Run = {
  db: InkOSDB;
  generation: number;
  controller: AbortController;
  requests: Map<string, { request: Request; readyAt: number }>;
  cleanup: () => void;
  timer?: ReturnType<typeof setTimeout>;
  timerAt?: number;
  draining: boolean;
  betweenPdfYieldMs: number;
  nextPdfAt: number;
};

let active: Run | undefined;
let failedGeneration: number | undefined;
const failedPdfHashes = new Set<string>();

export function needsThumbnailPackBackfill(doc: InkDocument): boolean {
  const packs = doc.thumbnailPacks;
  return doc.kind === 'pdf' && doc.trashedAt === null && !!doc.sourceSha256 &&
    (!packs || packs.pdfSha256 !== doc.sourceSha256 || !Array.isArray(packs.batches) || !packs.batches.length);
}

function canUseDatabase(db: InkOSDB, generation: number): boolean {
  return db === inkDb && generation === accountSessionGeneration() && (db !== personalInkDb || !accountCacheBlocked());
}

function isCurrent(run: Run): boolean {
  return active === run && !run.controller.signal.aborted && canUseDatabase(run.db, run.generation);
}

function dispose(run: Run, abort: boolean): void {
  if (active !== run) return;
  active = undefined;
  clearTimeout(run.timer);
  run.requests.clear();
  run.cleanup();
  if (abort) run.controller.abort();
}

export function stopThumbnailPackBackfill(): void {
  if (active) dispose(active, true);
}

export function resetThumbnailPackBackfillForTest(): void {
  stopThumbnailPackBackfill();
  failedPdfHashes.clear();
  failedGeneration = undefined;
}

function eligibleDocuments(db: InkOSDB, docs: CachedDocument[]): CachedDocument[] {
  return (db === personalInkDb ? filterAccountDocuments(docs, useInkStore.getState().workspaceSettings) : docs)
    .filter(needsThumbnailPackBackfill);
}

async function collectHashes(run: Run): Promise<Set<string>> {
  const { db } = run;
  const hashes = new Set<string>();
  const ids: string[] = [];
  const now = Date.now();
  let scan = false;
  for (const [key, { request, readyAt }] of run.requests) {
    if (readyAt > now) continue;
    run.requests.delete(key);
    if (request.type === 'scan') scan = true;
    else if (request.type === 'doc') ids.push(request.value);
    else hashes.add(request.value);
  }
  const docs = scan ? await db.documents.toArray() : ids.length ? await db.documents.bulkGet(ids) : [];
  for (const doc of eligibleDocuments(db, docs.filter((doc) => doc !== undefined))) {
    if (doc.sourceSha256) hashes.add(doc.sourceSha256);
  }
  return hashes;
}

async function backfillPdf(run: Run, hash: string): Promise<void> {
  if (failedPdfHashes.has(hash)) return;
  const { db, controller: { signal } } = run;
  const docs = await db.documents.where('sourceSha256').equals(hash).toArray();
  if (!isCurrent(run) || !docs.some(needsThumbnailPackBackfill)) return;
  const parentIds = [...new Set(docs.flatMap((doc) => doc.parentWorkspaceId ? [doc.parentWorkspaceId] : []))];
  const parents = db === personalInkDb && parentIds.length
    ? (await db.documents.bulkGet(parentIds)).filter((doc) => doc !== undefined) : [];
  if (!isCurrent(run) || !eligibleDocuments(db, [...docs, ...parents]).some((doc) => doc.sourceSha256 === hash)) return;
  const source = await db.blobs.get(hash);
  if (!source || !isCurrent(run)) return;

  const yieldMs = run.nextPdfAt - Date.now();
  if (yieldMs > 0) await yieldThumbnailWork(signal, yieldMs);
  await waitForThumbnailWorkIdle(signal, true, true);
  if (!isCurrent(run)) return;

  let packs: SourceBlob[];
  try {
    packs = await generateThumbnailPacks(source.blob, {
      signal, pauseWhenWriting: true, pauseWhenHidden: true, paceBatches: true,
      beforeBatch: async () => {
        await waitForThumbnailWorkIdle(signal, true, true);
        if (!isCurrent(run)) throw new DOMException('Account session changed', 'AbortError');
      },
    });
  } catch {
    packs = [];
  }
  if (!isCurrent(run)) return;
  try {
    if (!packs.length) {
      failedPdfHashes.add(hash);
      return;
    }
    const { persistThumbnailPacks } = await import('./library');
    await persistThumbnailPacks(db, hash, packs, signal, () => isCurrent(run));
  } finally {
    run.nextPdfAt = Date.now() + run.betweenPdfYieldMs;
  }
}

async function drain(run: Run): Promise<void> {
  const { signal } = run.controller;
  await waitForThumbnailWorkIdle(signal, true, true);
  if (!isCurrent(run)) return;
  for (const hash of await collectHashes(run)) {
    await waitForThumbnailWorkIdle(signal, true, true);
    if (!isCurrent(run)) return;
    // A failed cache read or write should not hold up the other PDFs.
    await backfillPdf(run, hash).catch(() => undefined);
  }
}

function armTimer(run: Run): void {
  if (run.draining || active !== run) return;
  if (!isCurrent(run) || !run.requests.size) {
    dispose(run, !isCurrent(run));
    return;
  }
  let earliest = Infinity;
  for (const { readyAt } of run.requests.values()) earliest = Math.min(earliest, readyAt);
  if (run.timerAt === earliest) return;
  clearTimeout(run.timer);
  run.timerAt = earliest;
  run.timer = setTimeout(() => {
    run.timer = run.timerAt = undefined;
    run.draining = true;
    void drain(run).catch(() => undefined).finally(() => {
      run.draining = false;
      armTimer(run);
    });
  }, Math.max(0, earliest - Date.now()));
}

function queueRequests(requests: Request[], options: BackfillOptions, generation = accountSessionGeneration()): void {
  const { db = inkDb, delayMs = CACHE_SETTLE_DELAY_MS, betweenPdfYieldMs = BATCH_YIELD_MS } = options;
  if (!requests.length || !canUseDatabase(db, generation)) return;
  if (failedGeneration !== generation) {
    failedPdfHashes.clear();
    failedGeneration = generation;
  }
  if (active && !isCurrent(active)) dispose(active, true);
  if (!active) {
    const host = typeof window === 'undefined' ? undefined : window;
    const cancel = () => dispose(run, true);
    const unsubscribe = subscribeAccountWorkInvalidation(cancel);
    const run: Run = {
      db, generation, controller: new AbortController(), requests: new Map(), draining: false, betweenPdfYieldMs, nextPdfAt: 0,
      cleanup: () => {
        unsubscribe();
        host?.removeEventListener('pagehide', cancel);
        host?.removeEventListener('beforeunload', cancel);
      },
    };
    active = run;
    host?.addEventListener('pagehide', cancel);
    host?.addEventListener('beforeunload', cancel);
  }
  const readyAt = Date.now() + delayMs;
  for (const request of requests) {
    const key = request.type === 'scan' ? 'scan' : `${request.type}:${request.value}`;
    if ((active.requests.get(key)?.readyAt ?? Infinity) > readyAt) active.requests.set(key, { request, readyAt });
  }
  armTimer(active);
}

export function scheduleStartupThumbnailPackBackfill(options: BackfillOptions = {}): void {
  if (useCollabStore.getState().mode === 'guest') return;
  queueRequests([{ type: 'scan' }], { delayMs: THUMBNAIL_PACK_BACKFILL_STARTUP_DELAY_MS, ...options });
}

export function enqueueThumbnailPackBackfill(target: BackfillTarget, options: BackfillOptions = {}): void {
  if (useCollabStore.getState().mode === 'guest') return;
  const requests: Request[] = (target.docIds ?? []).map((value) => ({ type: 'doc', value }));
  if (target.pdfSha256) requests.push({ type: 'hash', value: target.pdfSha256 });
  else if (target.docId) requests.push({ type: 'doc', value: target.docId });
  queueRequests(requests, options);
}

export function notifyPdfBlobCached(pdfSha256: string, docId?: string): void {
  enqueueThumbnailPackBackfill({ pdfSha256, docId });
}

export function enqueueWorkspaceThumbnailBackfill(docIds: readonly string[]): void {
  enqueueThumbnailPackBackfill({ docIds });
}

export function queueImportedThumbnails(doc: InkDocument, db: InkOSDB, generation: number): void {
  if (!needsThumbnailPackBackfill(doc) || !doc.sourceSha256) return;
  queueRequests([{ type: 'hash', value: doc.sourceSha256 }], { db, delayMs: 0 }, generation);
}
