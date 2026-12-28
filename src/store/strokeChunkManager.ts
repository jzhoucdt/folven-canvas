import {
  boxesIntersect,
  chunkCoordKey,
  selectManifestChunksForViewport,
  STROKE_CHUNK_SIZE,
  strokeChunkCoords,
  type TargetChunkManifest,
} from '../db/strokeChunkStore';
import type { InkOSDB } from '../db/inkDb';
import type { BBox, CanvasTargetId, InkDocument, Stroke } from '../types/ink';

export const DEFAULT_MAX_RESIDENT_CHUNK_STROKES = 25_000;
export const DEFAULT_MAX_RESIDENT_CHUNK_BYTES = 32 * 1024 * 1024;
export const DEFAULT_VIEWPORT_WIDTH = 1440;
export const DEFAULT_VIEWPORT_HEIGHT = 900;

export interface ResidentChunkEntry {
  coordKey: string;
  chunkX: number;
  chunkY: number;
  bounds: BBox;
  strokeIds: Set<string>;
  strokeCount: number;
  byteSize: number;
  lastAccessedAt: number;
}

export interface TargetChunkState {
  targetId: CanvasTargetId;
  manifest: TargetChunkManifest;
  chunks: Map<string, ResidentChunkEntry>;
  lastViewport?: BBox;
}

export interface ChunkEvictionOptions {
  activeTargetId?: CanvasTargetId | null;
  activeViewport?: BBox | null;
  protectedTargetIds?: ReadonlySet<CanvasTargetId>;
  protectedStrokeIds?: ReadonlySet<string>;
  maxStrokes?: number;
  maxBytes?: number;
}

export interface ChunkEvictionPlan {
  evictedByTarget: Map<CanvasTargetId, { coordKeys: string[]; strokeIds: Set<string> }>;
  evictedChunkCount: number;
  evictedStrokeCount: number;
}

/** Computes world-space viewport bounds matching `world()` in `src/canvas/geometry.ts`. */
export function viewportWorldBounds(
  camera: { x?: number; y?: number; zoom?: number } | undefined,
  viewportWidth = DEFAULT_VIEWPORT_WIDTH,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT,
): BBox {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : DEFAULT_VIEWPORT_WIDTH;
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const zoom = camera && Number.isFinite(camera.zoom) && (camera.zoom ?? 0) > 0.05 ? camera.zoom! : 1;
  const cx = camera && Number.isFinite(camera.x) ? camera.x! : 0;
  const cy = camera && Number.isFinite(camera.y) ? camera.y! : 0;
  const x0 = (0 - cx) / zoom;
  const y0 = (0 - cy) / zoom;
  const x1 = (width - cx) / zoom;
  const y1 = (height - cy) / zoom;
  return {
    minX: Math.min(x0, x1),
    minY: Math.min(y0, y1),
    maxX: Math.max(x0, x1),
    maxY: Math.max(y0, y1),
  };
}

/** Computes the initial world-space viewport from a document's persisted `readingState`. */
export function readingStateViewport(
  doc: Pick<InkDocument, 'readingState'> | undefined,
  viewportWidth?: number,
  viewportHeight?: number,
): BBox {
  const fallbackWidth = viewportWidth ?? (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : DEFAULT_VIEWPORT_WIDTH);
  const fallbackHeight = viewportHeight ?? (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : DEFAULT_VIEWPORT_HEIGHT);
  const rs = doc?.readingState;
  return viewportWorldBounds(
    rs ? { x: rs.cameraX, y: rs.cameraY, zoom: rs.zoom } : undefined,
    fallbackWidth,
    fallbackHeight,
  );
}

/** Tracks resident spatial stroke chunks across workspaces and enforces LRU memory budgets. */
export class StrokeChunkManager {
  private readonly targets = new Map<CanvasTargetId, TargetChunkState>();
  private accessClock = 0;
  maxResidentStrokes = DEFAULT_MAX_RESIDENT_CHUNK_STROKES;
  maxResidentBytes = DEFAULT_MAX_RESIDENT_CHUNK_BYTES;

  private tick(): number {
    return ++this.accessClock;
  }

  getTarget(targetId: CanvasTargetId): TargetChunkState | undefined {
    return this.targets.get(targetId);
  }

  isTargetChunked(targetId: CanvasTargetId): boolean {
    return Boolean(this.targets.get(targetId)?.manifest.migrated);
  }

  /** Registers or refreshes a migrated target's manifest and initial/newly loaded chunks. */
  registerLoadedChunks(
    targetId: CanvasTargetId,
    manifest: TargetChunkManifest,
    loadedChunks: ReadonlyMap<string, { strokes: Stroke[]; byteSize: number; bounds: BBox }>,
    viewport?: BBox,
  ): void {
    let state = this.targets.get(targetId);
    if (!state) {
      state = { targetId, manifest, chunks: new Map(), lastViewport: viewport };
      this.targets.set(targetId, state);
    } else {
      state.manifest = manifest;
      if (viewport) state.lastViewport = viewport;
    }

    const now = this.tick();
    for (const [coordKey, payload] of loadedChunks) {
      const comma = coordKey.indexOf(',');
      const chunkX = Number(coordKey.slice(0, comma));
      const chunkY = Number(coordKey.slice(comma + 1));
      const strokeIds = new Set<string>();
      for (let i = 0; i < payload.strokes.length; i++) strokeIds.add(payload.strokes[i].id);
      state.chunks.set(coordKey, {
        coordKey,
        chunkX,
        chunkY,
        bounds: payload.bounds,
        strokeIds,
        strokeCount: payload.strokes.length,
        byteSize: payload.byteSize,
        lastAccessedAt: now,
      });
    }
  }

  /**
   * Computes which chunks in `manifest` overlap `viewport` (+ `ringChunks`) and are not yet resident.
   * Also updates `lastAccessedAt` for already-resident overlapping chunks.
   */
  getMissingChunksForViewport(
    targetId: CanvasTargetId,
    viewport: BBox,
    ringChunks = 0,
  ): { chunkX: number; chunkY: number }[] {
    const state = this.targets.get(targetId);
    if (!state?.manifest.migrated) return [];
    if (ringChunks === 0) state.lastViewport = viewport;

    const needed = selectManifestChunksForViewport(state.manifest, viewport, ringChunks);
    const missing: { chunkX: number; chunkY: number }[] = [];
    const now = this.tick();

    for (let i = 0; i < needed.length; i++) {
      const entry = needed[i];
      const key = chunkCoordKey(entry.chunkX, entry.chunkY);
      const resident = state.chunks.get(key);
      if (resident) {
        resident.lastAccessedAt = now;
      } else {
        missing.push({ chunkX: entry.chunkX, chunkY: entry.chunkY });
      }
    }
    return missing;
  }

  /** Updates resident chunk tracking when strokes are added/updated in memory. */
  trackStrokeMutations(
    targetId: CanvasTargetId,
    removed: readonly Stroke[],
    inserted: readonly Stroke[],
  ): void {
    const state = this.targets.get(targetId);
    if (!state) return;
    const now = this.tick();

    for (let i = 0; i < removed.length; i++) {
      const stroke = removed[i];
      for (const chunk of state.chunks.values()) {
        if (chunk.strokeIds.delete(stroke.id)) {
          chunk.strokeCount = chunk.strokeIds.size;
        }
      }
    }

    for (let i = 0; i < inserted.length; i++) {
      const stroke = inserted[i];
      const { chunkX, chunkY } = strokeChunkCoords(stroke.bbox);
      const key = chunkCoordKey(chunkX, chunkY);
      let chunk = state.chunks.get(key);
      if (!chunk) {
        chunk = {
          coordKey: key,
          chunkX,
          chunkY,
          bounds: { ...stroke.bbox },
          strokeIds: new Set(),
          strokeCount: 0,
          byteSize: 0,
          lastAccessedAt: now,
        };
        state.chunks.set(key, chunk);
      }
      if (!chunk.strokeIds.has(stroke.id)) {
        chunk.strokeIds.add(stroke.id);
        chunk.strokeCount = chunk.strokeIds.size;
        chunk.byteSize += stroke.points.length * 24 + 220;
      }
      chunk.lastAccessedAt = now;
      chunk.bounds = {
        minX: Math.min(chunk.bounds.minX, stroke.bbox.minX),
        minY: Math.min(chunk.bounds.minY, stroke.bbox.minY),
        maxX: Math.max(chunk.bounds.maxX, stroke.bbox.maxX),
        maxY: Math.max(chunk.bounds.maxY, stroke.bbox.maxY),
      };
    }
  }

  /** Returns total resident strokes and bytes across all tracked targets. */
  getTotals(): { totalStrokes: number; totalBytes: number; totalChunks: number } {
    let totalStrokes = 0;
    let totalBytes = 0;
    let totalChunks = 0;
    for (const state of this.targets.values()) {
      for (const chunk of state.chunks.values()) {
        totalStrokes += chunk.strokeCount;
        totalBytes += chunk.byteSize;
        totalChunks++;
      }
    }
    return { totalStrokes, totalBytes, totalChunks };
  }

  /**
   * Selects and removes least-recently-used off-screen chunks once resident stroke count or byte
   * size exceeds the configured ceiling. Never evicts chunks intersecting the active viewport,
   * containing protected (unflushed/selected) strokes, or belonging to targets with active erase sessions.
   */
  evictOverBudget(options: ChunkEvictionOptions = {}): ChunkEvictionPlan {
    const maxStrokes = options.maxStrokes ?? this.maxResidentStrokes;
    const maxBytes = options.maxBytes ?? this.maxResidentBytes;
    const evictedByTarget = new Map<CanvasTargetId, { coordKeys: string[]; strokeIds: Set<string> }>();
    let { totalStrokes, totalBytes } = this.getTotals();

    if (totalStrokes <= maxStrokes && totalBytes <= maxBytes) {
      return { evictedByTarget, evictedChunkCount: 0, evictedStrokeCount: 0 };
    }

    const activeViewport = options.activeViewport
      ? {
          minX: options.activeViewport.minX - STROKE_CHUNK_SIZE,
          minY: options.activeViewport.minY - STROKE_CHUNK_SIZE,
          maxX: options.activeViewport.maxX + STROKE_CHUNK_SIZE,
          maxY: options.activeViewport.maxY + STROKE_CHUNK_SIZE,
        }
      : null;

    type Candidate = {
      targetId: CanvasTargetId;
      isActiveTarget: boolean;
      chunk: ResidentChunkEntry;
    };
    const candidates: Candidate[] = [];

    for (const state of this.targets.values()) {
      if (options.protectedTargetIds?.has(state.targetId)) continue;
      const isActiveTarget = Boolean(options.activeTargetId && state.targetId === options.activeTargetId);
      for (const chunk of state.chunks.values()) {
        if (isActiveTarget && activeViewport && boxesIntersect(chunk.bounds, activeViewport)) {
          continue;
        }
        if (options.protectedStrokeIds?.size) {
          let hasProtected = false;
          for (const id of chunk.strokeIds) {
            if (options.protectedStrokeIds.has(id)) {
              hasProtected = true;
              break;
            }
          }
          if (hasProtected) continue;
        }
        candidates.push({ targetId: state.targetId, isActiveTarget, chunk });
      }
    }

    // Evict inactive workspaces/targets first, then oldest lastAccessedAt.
    candidates.sort((a, b) => {
      if (a.isActiveTarget !== b.isActiveTarget) return a.isActiveTarget ? 1 : -1;
      return a.chunk.lastAccessedAt - b.chunk.lastAccessedAt;
    });

    let evictedChunkCount = 0;
    let evictedStrokeCount = 0;

    for (let i = 0; i < candidates.length; i++) {
      if (totalStrokes <= maxStrokes && totalBytes <= maxBytes) break;
      const { targetId, chunk } = candidates[i];
      const state = this.targets.get(targetId);
      if (!state) continue;
      state.chunks.delete(chunk.coordKey);
      totalStrokes -= chunk.strokeCount;
      totalBytes -= chunk.byteSize;
      evictedChunkCount++;
      evictedStrokeCount += chunk.strokeCount;

      let entry = evictedByTarget.get(targetId);
      if (!entry) {
        entry = { coordKeys: [], strokeIds: new Set() };
        evictedByTarget.set(targetId, entry);
      }
      entry.coordKeys.push(chunk.coordKey);
      for (const id of chunk.strokeIds) entry.strokeIds.add(id);
    }

    return { evictedByTarget, evictedChunkCount, evictedStrokeCount };
  }

  removeTarget(targetId: CanvasTargetId): void {
    this.targets.delete(targetId);
  }

  clear(): void {
    this.targets.clear();
  }
}

const managersByDb = new WeakMap<InkOSDB, StrokeChunkManager>();

export function getStrokeChunkManager(db: InkOSDB): StrokeChunkManager {
  let manager = managersByDb.get(db);
  if (!manager) {
    manager = new StrokeChunkManager();
    managersByDb.set(db, manager);
  }
  return manager;
}

export function resetStrokeChunkManager(db: InkOSDB): void {
  managersByDb.get(db)?.clear();
  managersByDb.delete(db);
}
