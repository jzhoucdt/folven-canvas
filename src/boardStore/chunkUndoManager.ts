import { invertMatrix, type Matrix } from '../canvas/geometry';
import type { BBox, Stroke } from '../types/ink';

export const CHUNK_UNDO_BYTE_CAP = 8 * 1024 * 1024;

export type ChunkTransform = (
  | { origin: readonly [number, number]; scale: number; delta: readonly [number, number] }
  | { matrix: Matrix; scaleStrokeWidth?: boolean }
) & { updatedAt?: number };

export interface ChunkTransformCorrection {
  id: string;
  points?: readonly (readonly [index: number, x: number, y: number])[];
  samples?: Stroke['points'];
  size?: number;
  updatedAt?: number;
  bbox?: BBox;
  fields?: Partial<Pick<Stroke, 'shape' | 'snappedShape' | 'rulerSnap' | 'dirty' | 'cluster_id' | 'transcription' | 'transcriptionFingerprint'>>;
}

export interface ChunkStrokeDelta {
  id: string;
  before: Partial<Stroke>;
  after: Partial<Stroke>;
}

export type ChunkUndoCommand =
  | { kind: 'create' | 'delete'; ids: readonly string[] }
  | { kind: 'mutate'; changes: readonly ChunkStrokeDelta[] }
  | { kind: 'edit'; created: readonly string[]; deleted: readonly string[]; changes: readonly ChunkStrokeDelta[]; recreated?: readonly { before: Stroke; after: Stroke; deletedAt: number }[] }
  | { kind: 'chunkTransform'; ids: readonly string[]; transform: ChunkTransform; corrections?: readonly ChunkTransformCorrection[] };

export type ChunkHistoryDirection = 'undo' | 'redo';
type ApplyHistory = (command: ChunkUndoCommand, direction: ChunkHistoryDirection) => void | Promise<void>;

export function invertChunkTransform(transform: ChunkTransform): ChunkTransform {
  if ('matrix' in transform) {
    const matrix = invertMatrix(transform.matrix);
    if (!matrix || !Object.values(matrix).every(Number.isFinite)) throw new RangeError('Invalid chunk transform');
    return { matrix, scaleStrokeWidth: transform.scaleStrokeWidth };
  }
  const { origin, scale, delta } = transform;
  const inverseScale = 1 / scale;
  const inverseDelta = [-delta[0] / scale, -delta[1] / scale] as const;
  if (scale <= 0 || inverseScale <= 0 || ![inverseScale, ...inverseDelta, ...origin].every(Number.isFinite)) {
    throw new RangeError('Invalid chunk transform');
  }
  return { origin, scale: inverseScale, delta: inverseDelta };
}

interface HistoryEntry {
  bytes: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const undefinedValue = Symbol();
const VALUE_TAG = '$fchkUndoValue';
const ENTRY_OVERHEAD_BYTES = 64;

function encode(command: ChunkUndoCommand): Uint8Array {
  return encoder.encode(JSON.stringify(command, (_key, value: unknown) => {
    if (value === undefined) return { [VALUE_TAG]: 'undefined' };
    if (Object.is(value, -0)) return { [VALUE_TAG]: '-0' };
    if (typeof value === 'number' && !Number.isFinite(value)) return { [VALUE_TAG]: String(value) };
    return value;
  }));
}

function decode(bytes: Uint8Array): ChunkUndoCommand {
  return JSON.parse(decoder.decode(bytes), (_key, value: unknown) => {
    if (!value || typeof value !== 'object') return value;
    const fields = value as Record<string, unknown>;
    if (Object.hasOwn(fields, VALUE_TAG) && Object.keys(fields).length === 1) {
      if (fields[VALUE_TAG] === 'undefined') return undefinedValue;
      return Number(fields[VALUE_TAG]);
    }
    for (const key of Object.keys(fields)) {
      if (fields[key] === undefinedValue) fields[key] = undefined;
    }
    return value;
  }) as ChunkUndoCommand;
}

function filterCommand(command: ChunkUndoCommand, keep: (id: string) => boolean): ChunkUndoCommand | undefined {
  if (command.kind === 'mutate') {
    const changes = command.changes.filter(({ id }) => keep(id));
    if (changes.length === command.changes.length) return command;
    if (changes.length) return { ...command, changes };
  } else if (command.kind === 'edit') {
    const created = command.created.filter(keep);
    const deleted = command.deleted.filter(keep);
    const changes = command.changes.filter(({ id }) => keep(id));
    const recreated = command.recreated?.filter(({ before }) => keep(before.id));
    if (created.length === command.created.length && deleted.length === command.deleted.length && changes.length === command.changes.length
      && recreated?.length === command.recreated?.length) return command;
    if (created.length || deleted.length || changes.length || recreated?.length) return { ...command, created, deleted, changes, ...(recreated && { recreated }) };
  } else {
    const ids = command.ids.filter(keep);
    if (ids.length === command.ids.length) return command;
    if (ids.length) return command.kind === 'chunkTransform'
      ? { ...command, ids, ...(command.corrections && { corrections: command.corrections.filter(({ id }) => keep(id)) }) }
      : { ...command, ids };
  }
  return undefined;
}

/** Retains encoded commands for affected rows. A record's identity survives undo and redo. */
export class ChunkUndoManager {
  private readonly undoStack = new Map<number, HistoryEntry>();
  private readonly redoStack: HistoryEntry[] = [];
  private head = 0;
  private tail = 0;
  private bytes = 0;
  private replaying = false;

  constructor(readonly byteCap = CHUNK_UNDO_BYTE_CAP) {
    if (!Number.isSafeInteger(byteCap) || byteCap < 0) throw new RangeError('Invalid chunk undo byte cap');
  }

  get byteLength(): number { return this.bytes; }
  get undoDepth(): number { return this.undoStack.size; }
  get redoDepth(): number { return this.redoStack.length; }
  get undoTop(): object | undefined { return this.undoStack.get(this.tail - 1); }
  get redoTop(): object | undefined { return this.redoStack.at(-1); }

  record(command: ChunkUndoCommand): void {
    this.assertIdle();
    const bytes = encode(command);
    const cost = bytes.byteLength + ENTRY_OVERHEAD_BYTES;
    if (cost > this.byteCap) {
      this.clear();
      return;
    }

    for (const entry of this.redoStack) this.bytes -= entry.bytes.byteLength + ENTRY_OVERHEAD_BYTES;
    this.redoStack.length = 0;
    while (this.bytes + cost > this.byteCap) {
      const first = this.undoStack.get(this.head)!;
      this.bytes -= first.bytes.byteLength + ENTRY_OVERHEAD_BYTES;
      this.undoStack.delete(this.head++);
    }
    this.undoStack.set(this.tail++, { bytes });
    this.bytes += cost;
  }

  undo(apply: ApplyHistory): Promise<boolean> { return this.replay('undo', apply); }
  redo(apply: ApplyHistory): Promise<boolean> { return this.replay('redo', apply); }

  clear(): void {
    this.assertIdle();
    this.undoStack.clear();
    this.redoStack.length = 0;
    this.head = 0;
    this.tail = 0;
    this.bytes = 0;
  }

  forgetStrokeIds(ids: ReadonlySet<string>): void {
    this.assertIdle();
    if (ids.size === 0) return;
    const keep = (id: string) => !ids.has(id);
    // Pruning may leave some rows still undoable within a grouped edit.
    const retain = (entry: HistoryEntry) => {
      const command = decode(entry.bytes);
      const filtered = filterCommand(command, keep);
      if (!filtered) return false;
      if (filtered !== command) entry.bytes = encode(filtered);
      this.bytes += entry.bytes.byteLength + ENTRY_OVERHEAD_BYTES;
      return true;
    };
    const undo = [...this.undoStack.values()];
    const redo = [...this.redoStack];
    this.clear();
    for (const entry of undo) if (retain(entry)) this.undoStack.set(this.tail++, entry);
    for (const entry of redo) if (retain(entry)) this.redoStack.push(entry);
  }

  private async replay(direction: ChunkHistoryDirection, apply: ApplyHistory): Promise<boolean> {
    this.assertIdle();
    const undo = direction === 'undo';
    const entry = undo ? this.undoStack.get(this.tail - 1) : this.redoStack.at(-1);
    if (!entry) return false;

    this.replaying = true;
    try {
      await apply(decode(entry.bytes), direction);
      if (undo) {
        this.undoStack.delete(--this.tail);
        this.redoStack.push(entry);
      } else {
        this.redoStack.pop();
        this.undoStack.set(this.tail++, entry);
      }
      return true;
    } finally {
      this.replaying = false;
    }
  }

  private assertIdle(): void {
    if (this.replaying) throw new Error('Chunk history replay is already in progress');
  }
}
