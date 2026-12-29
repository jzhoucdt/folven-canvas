import { isWritingFrozen } from './writingFreeze';

export type MemoryPressureLevel = 'normal' | 'moderate' | 'high' | 'critical';

export type MemoryEvictionTier = 1 | 2 | 3;

export interface MemorySubsystem {
  readonly id: string;
  readonly tier: MemoryEvictionTier;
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

const DEFAULT_SOFT_BUDGET_BYTES = 384 * 1024 * 1024;
const DEFAULT_HARD_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_WRITING_TIME_SLICE_MS = 4;
const DEFAULT_IDLE_TIME_SLICE_MS = 12;

type PressureListener = (pressure: MemoryPressureLevel) => void;

/**
 * Coordinates memory budgets and tiered, time-sliced pressure eviction across
 * canvas, geometry, worker raster, PDF, thumbnail, and clip blob caches.
 */
export class CanvasMemoryGovernor {
  private readonly subsystems = new Map<string, MemorySubsystem>();
  private readonly listeners = new Set<PressureListener>();
  private softBudgetBytes: number;
  private hardBudgetBytes: number;
  private readonly writingTimeSliceMs: number;
  private readonly idleTimeSliceMs: number;
  private pressure: MemoryPressureLevel = 'normal';
  private forcedPressure: MemoryPressureLevel | null = null;
  private lastEnforceAt = 0;

  constructor(options: CanvasMemoryGovernorOptions = {}) {
    this.softBudgetBytes = options.softBudgetBytes ?? DEFAULT_SOFT_BUDGET_BYTES;
    this.hardBudgetBytes = Math.max(this.softBudgetBytes, options.hardBudgetBytes ?? DEFAULT_HARD_BUDGET_BYTES);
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

  setBudgets(softBudgetBytes: number, hardBudgetBytes = Math.max(softBudgetBytes, this.hardBudgetBytes)): void {
    this.softBudgetBytes = Math.max(0, softBudgetBytes);
    this.hardBudgetBytes = Math.max(this.softBudgetBytes, hardBudgetBytes);
    this.updatePressure(this.totalBytes());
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

  /**
   * Checks global usage and runs a bounded-time tiered eviction pass if over budget.
   * Returns total estimated bytes freed.
   */
  enforceBudget(now = performance.now()): number {
    const total = this.totalBytes();
    const level = this.computePressure(total);
    this.updatePressure(total);
    if (total <= this.softBudgetBytes) return 0;
    // Throttle routine checks slightly during active writing to avoid hot-loop overhead.
    if (isWritingFrozen() && total < this.hardBudgetBytes && now - this.lastEnforceAt < 16) return 0;
    this.lastEnforceAt = now;
    const targetBytes = total > this.hardBudgetBytes ? Math.floor(this.softBudgetBytes * 0.85) : this.softBudgetBytes;
    return this.runEvictionPass(total - targetBytes, level, now);
  }

  /**
   * Explicitly triggers a memory pressure event (e.g., on workspace switch, low-memory signal, or tests).
   * Returns total estimated bytes freed.
   */
  triggerPressure(
    level: Exclude<MemoryPressureLevel, 'normal'> = 'high',
    targetBytes?: number,
    now = performance.now(),
  ): number {
    this.forcedPressure = level;
    this.emitPressure();
    const total = this.totalBytes();
    const desiredRemaining = targetBytes ?? (
      level === 'critical' ? 0 :
      level === 'high' ? Math.floor(this.softBudgetBytes * 0.25) :
      Math.floor(this.softBudgetBytes * 0.6)
    );
    const reduction = Math.max(0, total - desiredRemaining);
    const freed = reduction > 0 ? this.runEvictionPass(reduction, level, now, true) : 0;
    const after = this.totalBytes();
    this.forcedPressure = null;
    this.updatePressure(after);
    return freed;
  }

  /** Allows tests or callers to pin a pressure level explicitly (null clears the override). */
  setPressureOverride(level: MemoryPressureLevel | null): void {
    const before = this.getPressure();
    this.forcedPressure = level;
    if (this.getPressure() !== before) this.emitPressure();
  }

  private computePressure(totalBytes: number): MemoryPressureLevel {
    if (totalBytes >= this.hardBudgetBytes) return 'critical';
    if (totalBytes >= this.softBudgetBytes) return 'high';
    if (totalBytes >= this.softBudgetBytes * 0.75) return 'moderate';
    return 'normal';
  }

  private updatePressure(totalBytes: number): void {
    const before = this.getPressure();
    this.pressure = this.computePressure(totalBytes);
    if (this.getPressure() !== before) this.emitPressure();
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
    now: number,
    unboundedSlice = false,
  ): number {
    if (targetReductionBytes <= 0) return 0;
    const maxTier: MemoryEvictionTier = level === 'critical' ? 3 : level === 'high' ? 2 : 1;
    const timeSliceMs = unboundedSlice
      ? Number.POSITIVE_INFINITY
      : isWritingFrozen()
        ? this.writingTimeSliceMs
        : this.idleTimeSliceMs;
    const deadlineMs = now + timeSliceMs;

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

export const canvasMemoryGovernor = new CanvasMemoryGovernor();
