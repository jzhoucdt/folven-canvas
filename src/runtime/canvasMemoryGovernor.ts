import { isWritingFrozen } from './writingFreeze';
import { getHostMemoryBudgets, subscribeHostMemoryTier } from './hostMemoryTier';

// Chromium can retain both a Canvas backing store and a GPU copy of its pixels.
export const GPU_CANVAS_MEMORY_MULTIPLIER = 2;
export const MAIN_CHUNK_GEOMETRY_MAX_BYTES = 32 * 1024 * 1024;
export const WORKER_CHUNK_GEOMETRY_MAX_BYTES = 16 * 1024 * 1024;

export type MemoryPressureLevel = 'normal' | 'moderate' | 'high' | 'critical';

export type MemoryEvictionTier = 1 | 2 | 3;

export interface MemorySubsystem {
  readonly id: string;
  readonly tier: MemoryEvictionTier;
  readonly idleTrim?: {
    readonly targetBytes: number;
    /** Retain pinned, visible, and in-flight resources during an idle pass. */
    evictToBytes(targetBytes: number, deadlineMs: number): number;
  };
  getBytes(): number;
  /**
   * Evict unpinned resources to free up to `targetReductionBytes`.
   * Must respect `deadlineMs` (compared against `performance.now()`) to avoid input latency spikes.
   * Returns estimated bytes freed.
   */
  evict(targetReductionBytes: number, pressure: MemoryPressureLevel, deadlineMs: number): number;
}

export interface MemoryGovernorSnapshot {
  totalBytes: number;
  softBudgetBytes: number;
  hardBudgetBytes: number;
  pressure: MemoryPressureLevel;
  subsystems: Record<string, { tier: MemoryEvictionTier; bytes: number }>;
}

export interface CanvasMemoryGovernorOptions {
  softBudgetBytes?: number;
  hardBudgetBytes?: number;
  writingTimeSliceMs?: number;
  idleTimeSliceMs?: number;
}

const DEFAULT_WRITING_TIME_SLICE_MS = 4;
const DEFAULT_IDLE_TIME_SLICE_MS = 12;
const DEFAULT_IDLE_TRIM_DELAY_MS = 15_000;
const UNFOCUSED_IDLE_TRIM_DELAY_MS = 60_000;
const ZERO_EVICTION_COOLDOWN_MS = 10_000;
const ZERO_EVICTION_GROWTH_THRESHOLD_BYTES = 4 * 1024 * 1024;
const PRESSURE_RISE_DELAY_MS = 250;
const PRESSURE_RECOVERY_DELAY_MS = 1000;
const PRESSURE_RANK: Record<MemoryPressureLevel, number> = { normal: 0, moderate: 1, high: 2, critical: 3 };

type PressureListener = (pressure: MemoryPressureLevel) => void;
type UsageListener = (totalBytes: number, softBudgetBytes: number, hardBudgetBytes: number) => void;

/**
 * Coordinates memory budgets and tiered, time-sliced pressure eviction across
 * canvas, geometry, worker raster, PDF, thumbnail, and clip blob caches.
 */
export class CanvasMemoryGovernor {
  private readonly subsystems = new Map<string, MemorySubsystem>();
  private readonly listeners = new Set<PressureListener>();
  private readonly usageListeners = new Set<UsageListener>();
  private softBudgetBytes: number;
  private hardBudgetBytes: number;
  private readonly writingTimeSliceMs: number;
  private readonly idleTimeSliceMs: number;
  private pressure: MemoryPressureLevel = 'normal';
  private forcedPressure: MemoryPressureLevel | null = null;
  private pendingPressure?: { level: MemoryPressureLevel; since: number };
  private pressureCheckTimer?: ReturnType<typeof setTimeout>;
  private lastCriticalCheckBytes?: number;
  private lastZeroEvictionAt?: number;
  private lastZeroEvictionBytes = 0;
  private idleTrimTimer?: ReturnType<typeof setTimeout>;
  private idleTrimAt = 0;

  constructor(options: CanvasMemoryGovernorOptions = {}) {
    const budgets = getHostMemoryBudgets();
    this.softBudgetBytes = options.softBudgetBytes ?? budgets.canvasSoftBytes;
    this.hardBudgetBytes = Math.max(this.softBudgetBytes, options.hardBudgetBytes ?? budgets.canvasHardBytes);
    this.writingTimeSliceMs = options.writingTimeSliceMs ?? DEFAULT_WRITING_TIME_SLICE_MS;
    this.idleTimeSliceMs = options.idleTimeSliceMs ?? DEFAULT_IDLE_TIME_SLICE_MS;
  }

  register(subsystem: MemorySubsystem): () => void {
    this.subsystems.set(subsystem.id, subsystem);
    return () => {
      if (this.subsystems.get(subsystem.id) === subsystem) {
        this.subsystems.delete(subsystem.id);
      }
    };
  }

  subscribePressure(listener: PressureListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeUsage(listener: UsageListener): () => void {
    this.usageListeners.add(listener);
    return () => {
      this.usageListeners.delete(listener);
    };
  }

  setBudgets(softBudgetBytes: number, hardBudgetBytes = Math.max(softBudgetBytes, this.hardBudgetBytes)): void {
    this.softBudgetBytes = Math.max(0, softBudgetBytes);
    this.hardBudgetBytes = Math.max(this.softBudgetBytes, hardBudgetBytes);
    this.lastZeroEvictionAt = undefined;
    this.lastZeroEvictionBytes = 0;
    this.enforceBudget();
  }

  getPressure(): MemoryPressureLevel {
    return this.forcedPressure ?? this.pressure;
  }

  totalBytes(): number {
    let total = 0;
    for (const subsystem of this.subsystems.values()) {
      total += Math.max(0, subsystem.getBytes());
    }
    return total;
  }

  snapshot(): MemoryGovernorSnapshot {
    let totalBytes = 0;
    const subsystems: Record<string, { tier: MemoryEvictionTier; bytes: number }> = {};
    for (const [id, subsystem] of this.subsystems) {
      const bytes = Math.max(0, subsystem.getBytes());
      totalBytes += bytes;
      subsystems[id] = { tier: subsystem.tier, bytes };
    }
    return {
      totalBytes,
      softBudgetBytes: this.softBudgetBytes,
      hardBudgetBytes: this.hardBudgetBytes,
      pressure: this.getPressure(),
      subsystems,
    };
  }

  /** Called after a cache grows past its idle working set. */
  scheduleIdleTrim(delayMs = DEFAULT_IDLE_TRIM_DELAY_MS): void {
    if (this.idleTrimTimer !== undefined) {
      this.idleTrimAt = performance.now() + delayMs;
      return;
    }
    for (const subsystem of this.subsystems.values()) {
      const trim = subsystem.idleTrim;
      if (trim && subsystem.getBytes() > trim.targetBytes) {
        this.idleTrimAt = performance.now() + delayMs;
        this.queueIdleTrim(delayMs);
        return;
      }
    }
  }

  observePageLifecycle(pageWindow: Window, pageDocument: Document): () => void {
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelBlurTrim = () => {
      clearTimeout(blurTimer);
      blurTimer = undefined;
    };
    const onBlur = () => {
      if (blurTimer !== undefined) return;
      blurTimer = setTimeout(() => {
        blurTimer = undefined;
        this.trimIdleOffViewport();
      }, UNFOCUSED_IDLE_TRIM_DELAY_MS);
    };
    const onVisibilityChange = () => {
      if (pageDocument.visibilityState === 'hidden') {
        hiddenTimer ??= setTimeout(() => {
          hiddenTimer = undefined;
          this.trimIdleOffViewport();
        }, DEFAULT_IDLE_TRIM_DELAY_MS);
      } else {
        clearTimeout(hiddenTimer);
        hiddenTimer = undefined;
        cancelBlurTrim();
      }
    };
    pageWindow.addEventListener('blur', onBlur);
    pageWindow.addEventListener('focus', cancelBlurTrim);
    pageDocument.addEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange();
    return () => {
      pageWindow.removeEventListener('blur', onBlur);
      pageWindow.removeEventListener('focus', cancelBlurTrim);
      pageDocument.removeEventListener('visibilitychange', onVisibilityChange);
      clearTimeout(hiddenTimer);
      cancelBlurTrim();
    };
  }

  /** Runs one bounded pass, independently of pressure eviction and backing DPR. */
  trimIdleOffViewport(): number {
    clearTimeout(this.idleTrimTimer);
    this.idleTrimTimer = undefined;
    if (isWritingFrozen()) return 0;
    const deadlineMs = performance.now() + this.idleTimeSliceMs;
    let freed = 0;
    for (const subsystem of this.subsystems.values()) {
      if (performance.now() >= deadlineMs) break;
      const trim = subsystem.idleTrim;
      if (trim && subsystem.getBytes() > trim.targetBytes) {
        freed += trim.evictToBytes(trim.targetBytes, deadlineMs);
      }
    }
    return freed;
  }

  private queueIdleTrim(delayMs: number): void {
    this.idleTrimTimer = setTimeout(() => {
      this.idleTrimTimer = undefined;
      if (isWritingFrozen()) return;
      const remaining = this.idleTrimAt - performance.now();
      // Allocations can move the deadline without creating or clearing a timer per stroke.
      if (remaining > 0) this.queueIdleTrim(remaining);
      else this.trimIdleOffViewport();
    }, delayMs);
  }

  /**
   * Checks global usage and runs a bounded-time tiered eviction pass if over budget.
   * Returns total estimated bytes freed.
   */
  enforceBudget(now?: number): number {
    const currentNow = now ?? performance.now();
    const total = this.totalBytes();
    let freed = 0;
    let after = total;
    if (total >= this.softBudgetBytes) {
      const emergency = total >= this.hardBudgetBytes;
      const inZeroEvictionCooldown = !emergency
        && now === undefined
        && this.lastZeroEvictionAt !== undefined
        && currentNow - this.lastZeroEvictionAt < ZERO_EVICTION_COOLDOWN_MS
        && total < this.lastZeroEvictionBytes + ZERO_EVICTION_GROWTH_THRESHOLD_BYTES;
      if (!inZeroEvictionCooldown) {
        const targetBytes = emergency ? Math.floor(this.softBudgetBytes * 0.85) : this.softBudgetBytes;
        freed = this.runEvictionPass(total - targetBytes, emergency ? 'critical' : 'high', emergency);
        after = this.totalBytes();
        if (freed === 0) {
          this.lastZeroEvictionAt = currentNow;
          this.lastZeroEvictionBytes = after;
        } else {
          this.lastZeroEvictionAt = undefined;
          this.lastZeroEvictionBytes = 0;
        }
      }
    } else if (this.lastZeroEvictionAt !== undefined) {
      this.lastZeroEvictionAt = undefined;
      this.lastZeroEvictionBytes = 0;
    }
    this.updatePressure(after, currentNow, now === undefined);
    this.emitUsage(after);
    return freed;
  }

  /**
   * Explicitly triggers a memory pressure event (e.g., on workspace switch, low-memory signal, or tests).
   * Returns total estimated bytes freed.
   */
  triggerPressure(
    level: Exclude<MemoryPressureLevel, 'normal'> = 'high',
    targetBytes?: number,
    now?: number,
  ): number {
    this.lastZeroEvictionAt = undefined;
    this.lastZeroEvictionBytes = 0;
    const override = this.forcedPressure;
    const previous = this.getPressure();
    this.forcedPressure = level;
    if (previous !== level) this.emitPressure();
    const total = this.totalBytes();
    const desiredRemaining = targetBytes ?? (
      level === 'critical' ? 0 :
      level === 'high' ? Math.floor(this.softBudgetBytes * 0.25) :
      Math.floor(this.softBudgetBytes * 0.6)
    );
    const reduction = Math.max(0, total - desiredRemaining);
    const freed = this.runEvictionPass(reduction, level, total >= this.hardBudgetBytes, true);
    const after = this.totalBytes();
    this.updatePressure(after, now ?? performance.now(), now === undefined);
    this.forcedPressure = override;
    if (this.getPressure() !== level) this.emitPressure();
    this.emitUsage(after);
    return freed;
  }

  /** Allows tests or callers to pin a pressure level explicitly (null clears the override). */
  setPressureOverride(level: MemoryPressureLevel | null): void {
    const before = this.getPressure();
    this.forcedPressure = level;
    if (this.getPressure() !== before) this.emitPressure();
  }

  private computePressure(bytes: number): MemoryPressureLevel {
    const moderateThreshold = this.softBudgetBytes * 0.75;
    const currentRank = PRESSURE_RANK[this.pressure];
    if (bytes >= this.hardBudgetBytes || (this.pressure === 'critical' && bytes >= this.hardBudgetBytes * 0.85)) return 'critical';
    if (bytes >= this.softBudgetBytes || (currentRank >= PRESSURE_RANK.high && bytes >= this.softBudgetBytes * 0.75)) return 'high';
    if (bytes >= moderateThreshold || (currentRank >= PRESSURE_RANK.moderate && bytes >= moderateThreshold * 0.75)) return 'moderate';
    return 'normal';
  }

  private cancelPressureCheck(): void {
    clearTimeout(this.pressureCheckTimer);
    this.pressureCheckTimer = undefined;
  }

  private schedulePressureCheck(delayMs: number): void {
    if (this.pressureCheckTimer !== undefined) return;
    this.pressureCheckTimer = setTimeout(() => {
      this.pressureCheckTimer = undefined;
      this.enforceBudget();
    }, delayMs);
  }

  private scheduleCriticalCheck(totalBytes: number): void {
    if (totalBytes === this.lastCriticalCheckBytes) return;
    this.lastCriticalCheckBytes = totalBytes;
    this.schedulePressureCheck(PRESSURE_RECOVERY_DELAY_MS);
  }

  private updatePressure(totalBytes: number, now: number, recheck: boolean): void {
    const level = this.computePressure(totalBytes);
    if (level === this.pressure) {
      if (this.pendingPressure) this.cancelPressureCheck();
      this.pendingPressure = undefined;
      if (recheck && level === 'critical') this.scheduleCriticalCheck(totalBytes);
      return;
    }
    if (level !== 'critical') {
      if (this.pendingPressure?.level !== level) {
        this.cancelPressureCheck();
        this.pendingPressure = { level, since: now };
      }
      const rising = PRESSURE_RANK[level] > PRESSURE_RANK[this.pressure];
      const delay = rising ? PRESSURE_RISE_DELAY_MS : PRESSURE_RECOVERY_DELAY_MS;
      const remaining = delay - (now - this.pendingPressure.since);
      if (remaining > 0) {
        if (recheck) this.schedulePressureCheck(remaining);
        return;
      }
    }
    this.cancelPressureCheck();
    this.pendingPressure = undefined;
    const before = this.getPressure();
    this.pressure = level;
    if (level !== 'critical') this.lastCriticalCheckBytes = undefined;
    else if (recheck) this.scheduleCriticalCheck(totalBytes);
    if (this.getPressure() !== before) this.emitPressure();
  }

  private emitUsage(totalBytes: number): void {
    for (const listener of this.usageListeners) {
      try {
        listener(totalBytes, this.softBudgetBytes, this.hardBudgetBytes);
      } catch {
        // Isolate subscriber errors from memory reclamation.
      }
    }
  }

  private emitPressure(): void {
    const current = this.getPressure();
    for (const listener of this.listeners) {
      try {
        listener(current);
      } catch {
        // Isolate subscriber errors from memory reclamation.
      }
    }
  }

  private runEvictionPass(
    targetReductionBytes: number,
    level: MemoryPressureLevel,
    emergency: boolean,
    unboundedSlice = false,
  ): number {
    if (targetReductionBytes <= 0) return 0;
    const writing = isWritingFrozen();
    if (writing && !emergency) return 0;
    const maxTier: MemoryEvictionTier = level === 'critical' ? 3 : level === 'high' ? 2 : 1;
    const timeSliceMs = unboundedSlice && !writing
      ? Number.POSITIVE_INFINITY
      : writing
        ? this.writingTimeSliceMs
        : this.idleTimeSliceMs;
    const deadlineMs = performance.now() + timeSliceMs;

    let remaining = targetReductionBytes;
    let totalFreed = 0;

    for (let tier = 1 as MemoryEvictionTier; tier <= maxTier; tier = (tier + 1) as MemoryEvictionTier) {
      if (remaining <= 0) break;
      const tierSubsystems: MemorySubsystem[] = [];
      for (const subsystem of this.subsystems.values()) {
        if (subsystem.tier === tier) tierSubsystems.push(subsystem);
      }
      // Evict largest consumers within the tier first.
      tierSubsystems.sort((a, b) => b.getBytes() - a.getBytes());
      for (const subsystem of tierSubsystems) {
        if (remaining <= 0) break;
        if (performance.now() >= deadlineMs) return totalFreed;
        const before = Math.max(0, subsystem.getBytes());
        if (before <= 0) continue;
        const freed = Math.max(0, subsystem.evict(remaining, level, deadlineMs));
        totalFreed += freed;
        remaining -= freed;
      }
    }

    return totalFreed;
  }
}

interface ChunkGeometryResidency {
  readonly residency: 'main' | 'worker';
  readonly residentChunkBytes: number;
  evictResidentBytes(targetReductionBytes: number, deadlineMs?: number): number;
  subscribeChunkResidency(listener: (incomingBytes: number) => boolean): () => void;
}

type ChunkGeometryGroup = { readonly caches: Set<ChunkGeometryResidency>; readonly unregister: () => void };
const chunkGeometryGroups = new WeakMap<CanvasMemoryGovernor, Map<ChunkGeometryResidency['residency'], ChunkGeometryGroup>>();

/** Share each realm's byte cap across registered chunk targets. */
export function registerChunkGeometryMemory(governor: CanvasMemoryGovernor, cache: ChunkGeometryResidency): () => void {
  let groups = chunkGeometryGroups.get(governor);
  if (!groups) {
    groups = new Map();
    chunkGeometryGroups.set(governor, groups);
  }
  const { residency } = cache;
  let group = groups.get(residency);
  if (!group) {
    const caches = new Set<ChunkGeometryResidency>();
    const bytes = () => {
      let total = 0;
      for (const member of caches) total += member.residentChunkBytes;
      return total;
    };
    const evict = (target: number, deadline: number) => {
      let freed = 0;
      for (const member of caches) {
        if (freed >= target || performance.now() >= deadline) break;
        freed += member.evictResidentBytes(target - freed, deadline);
      }
      return freed;
    };
    group = {
      caches,
      unregister: governor.register({ id: `ink-chunk-geometry-${residency}`, tier: 1, getBytes: bytes,
        evict: (target, _pressure, deadline) => evict(target, deadline) }),
    };
    groups.set(residency, group);
  }
  const { caches, unregister } = group;
  const limit = residency === 'worker' ? WORKER_CHUNK_GEOMETRY_MAX_BYTES : MAIN_CHUNK_GEOMETRY_MAX_BYTES;
  const trim = (incomingBytes: number) => {
    // Keep the most recently populated cache last in the cross-target eviction order.
    caches.delete(cache);
    caches.add(cache);
    let remaining = incomingBytes - limit;
    for (const member of caches) remaining += member.residentChunkBytes;
    for (const member of caches) {
      if (remaining <= 0) break;
      remaining -= member.evictResidentBytes(remaining);
    }
    return remaining <= 0;
  };
  const stopReporting = cache.subscribeChunkResidency(trim);
  trim(0);
  return () => {
    stopReporting();
    caches.delete(cache);
    if (!caches.size) {
      unregister();
      groups.delete(residency);
    }
  };
}

export const canvasMemoryGovernor = new CanvasMemoryGovernor();
subscribeHostMemoryTier((tier) => {
  const { canvasSoftBytes, canvasHardBytes } = getHostMemoryBudgets(tier);
  canvasMemoryGovernor.setBudgets(canvasSoftBytes, canvasHardBytes);
});
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const stopObserving = canvasMemoryGovernor.observePageLifecycle(window, document);
  import.meta.hot?.dispose(stopObserving);
}
