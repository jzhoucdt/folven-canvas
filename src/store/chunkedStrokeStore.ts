import type { Stroke } from '../types/ink';

export const STROKE_CHUNK_SIZE = 512;
const STROKE_CHUNK_SPLIT_THRESHOLD = STROKE_CHUNK_SIZE * 2;

export type PositionedStroke = { entity: Stroke; index: number };

export interface StrokeChunkLocation {
  chunkIndex: number;
  offset: number;
}

interface ChunkedStrokeState {
  chunks: Stroke[][];
  chunkOffsets: number[];
  totalLength: number;
  uniformChunkSize: boolean;
  idIndex?: Map<string, StrokeChunkLocation>;
}

const chunkedStateByView = new WeakMap<readonly Stroke[], ChunkedStrokeState>();

function buildChunkOffsets(chunks: readonly (readonly Stroke[])[]): {
  chunkOffsets: number[];
  totalLength: number;
  uniformChunkSize: boolean;
} {
  const chunkOffsets = new Array<number>(chunks.length);
  let total = 0;
  let uniform = true;
  const lastIndex = chunks.length - 1;
  for (let i = 0; i < chunks.length; i += 1) {
    chunkOffsets[i] = total;
    const len = chunks[i].length;
    if (i < lastIndex && len !== STROKE_CHUNK_SIZE) uniform = false;
    total += len;
  }
  return { chunkOffsets, totalLength: total, uniformChunkSize: uniform };
}

function buildIdIndex(chunks: readonly (readonly Stroke[])[]): Map<string, StrokeChunkLocation> {
  const map = new Map<string, StrokeChunkLocation>();
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    for (let offset = 0; offset < chunk.length; offset += 1) {
      map.set(chunk[offset].id, { chunkIndex, offset });
    }
  }
  return map;
}

function ensureIdIndex(state: ChunkedStrokeState): Map<string, StrokeChunkLocation> {
  if (!state.idIndex) state.idIndex = buildIdIndex(state.chunks);
  return state.idIndex;
}

function locateGlobalIndex(state: ChunkedStrokeState, index: number): StrokeChunkLocation | undefined {
  if (index < 0 || index >= state.totalLength) return undefined;
  const { chunks, chunkOffsets } = state;
  if (chunks.length === 0) return undefined;
  if (state.uniformChunkSize) {
    const chunkIndex = Math.floor(index / STROKE_CHUNK_SIZE);
    const offset = index - chunkIndex * STROKE_CHUNK_SIZE;
    if (chunkIndex < chunks.length && offset < chunks[chunkIndex].length) {
      return { chunkIndex, offset };
    }
  }
  let low = 0;
  let high = chunks.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const start = chunkOffsets[mid];
    const end = start + chunks[mid].length;
    if (index < start) {
      high = mid - 1;
    } else if (index >= end) {
      low = mid + 1;
    } else {
      return { chunkIndex: mid, offset: index - start };
    }
  }
  return undefined;
}

function getStrokeAt(state: ChunkedStrokeState, index: number): Stroke | undefined {
  const loc = locateGlobalIndex(state, index);
  return loc ? state.chunks[loc.chunkIndex][loc.offset] : undefined;
}

function toPlainArray(state: ChunkedStrokeState): Stroke[] {
  const result = new Array<Stroke>(state.totalLength);
  let cursor = 0;
  for (let c = 0; c < state.chunks.length; c += 1) {
    const chunk = state.chunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      result[cursor++] = chunk[i];
    }
  }
  return result;
}

function createChunkedStrokeView(state: ChunkedStrokeState): Stroke[] {
  const target: Stroke[] = [];

  function* iterate(): IterableIterator<Stroke> {
    for (let c = 0; c < state.chunks.length; c += 1) {
      const chunk = state.chunks[c];
      for (let i = 0; i < chunk.length; i += 1) {
        yield chunk[i];
      }
    }
  }

  const methods: Record<string | symbol, unknown> = {
    [Symbol.iterator]: iterate,
    at(index: number): Stroke | undefined {
      const normalized = index < 0 ? state.totalLength + index : index;
      return getStrokeAt(state, normalized);
    },
    forEach(callback: (value: Stroke, index: number, array: Stroke[]) => void, thisArg?: unknown): void {
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          callback.call(thisArg, chunk[i], globalIndex++, proxy);
        }
      }
    },
    map<U>(callback: (value: Stroke, index: number, array: Stroke[]) => U, thisArg?: unknown): U[] {
      const out = new Array<U>(state.totalLength);
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          out[globalIndex] = callback.call(thisArg, chunk[i], globalIndex, proxy);
          globalIndex += 1;
        }
      }
      return out;
    },
    filter(predicate: (value: Stroke, index: number, array: Stroke[]) => unknown, thisArg?: unknown): Stroke[] {
      const out: Stroke[] = [];
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          const item = chunk[i];
          if (predicate.call(thisArg, item, globalIndex, proxy)) out.push(item);
          globalIndex += 1;
        }
      }
      return out;
    },
    flatMap<U>(callback: (value: Stroke, index: number, array: Stroke[]) => U | readonly U[], thisArg?: unknown): U[] {
      const out: U[] = [];
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          const mapped = callback.call(thisArg, chunk[i], globalIndex++, proxy);
          if (Array.isArray(mapped)) {
            for (let m = 0; m < mapped.length; m += 1) out.push(mapped[m]);
          } else {
            out.push(mapped as U);
          }
        }
      }
      return out;
    },
    some(predicate: (value: Stroke, index: number, array: Stroke[]) => unknown, thisArg?: unknown): boolean {
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          if (predicate.call(thisArg, chunk[i], globalIndex++, proxy)) return true;
        }
      }
      return false;
    },
    every(predicate: (value: Stroke, index: number, array: Stroke[]) => unknown, thisArg?: unknown): boolean {
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          if (!predicate.call(thisArg, chunk[i], globalIndex++, proxy)) return false;
        }
      }
      return true;
    },
    find(predicate: (value: Stroke, index: number, array: Stroke[]) => unknown, thisArg?: unknown): Stroke | undefined {
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          const item = chunk[i];
          if (predicate.call(thisArg, item, globalIndex++, proxy)) return item;
        }
      }
      return undefined;
    },
    findIndex(predicate: (value: Stroke, index: number, array: Stroke[]) => unknown, thisArg?: unknown): number {
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          if (predicate.call(thisArg, chunk[i], globalIndex, proxy)) return globalIndex;
          globalIndex += 1;
        }
      }
      return -1;
    },
    indexOf(searchElement: Stroke, fromIndex = 0): number {
      const start = Math.max(0, fromIndex < 0 ? state.totalLength + fromIndex : fromIndex);
      if (start >= state.totalLength) return -1;
      const loc = locateGlobalIndex(state, start);
      if (!loc) return -1;
      let globalIndex = start;
      for (let c = loc.chunkIndex; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        const iStart = c === loc.chunkIndex ? loc.offset : 0;
        for (let i = iStart; i < chunk.length; i += 1) {
          if (chunk[i] === searchElement) return globalIndex;
          globalIndex += 1;
        }
      }
      return -1;
    },
    includes(searchElement: Stroke, fromIndex = 0): boolean {
      const start = Math.max(0, fromIndex < 0 ? state.totalLength + fromIndex : fromIndex);
      if (start === 0 && searchElement && typeof searchElement === 'object' && typeof searchElement.id === 'string') {
        const index = ensureIdIndex(state);
        const loc = index.get(searchElement.id);
        return loc !== undefined && state.chunks[loc.chunkIndex][loc.offset] === searchElement;
      }
      return (methods.indexOf as (s: Stroke, f?: number) => number)(searchElement, start) !== -1;
    },
    slice(start?: number, end?: number): Stroke[] {
      const len = state.totalLength;
      const s = start === undefined ? 0 : start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
      const e = end === undefined ? len : end < 0 ? Math.max(len + end, 0) : Math.min(end, len);
      if (s >= e) return [];
      const out = new Array<Stroke>(e - s);
      const loc = locateGlobalIndex(state, s);
      if (!loc) return [];
      let remaining = e - s;
      let cursor = 0;
      for (let c = loc.chunkIndex; c < state.chunks.length && remaining > 0; c += 1) {
        const chunk = state.chunks[c];
        const iStart = c === loc.chunkIndex ? loc.offset : 0;
        const count = Math.min(chunk.length - iStart, remaining);
        for (let i = 0; i < count; i += 1) {
          out[cursor++] = chunk[iStart + i];
        }
        remaining -= count;
      }
      return out;
    },
    concat(...items: (Stroke | ConcatArray<Stroke>)[]): Stroke[] {
      const base = toPlainArray(state);
      return base.concat(...items);
    },
    reduce<U>(callback: (acc: U, value: Stroke, index: number, array: Stroke[]) => U, ...rest: [U?]): U {
      let hasAcc = rest.length >= 1;
      let acc = rest[0] as U;
      let globalIndex = 0;
      for (let c = 0; c < state.chunks.length; c += 1) {
        const chunk = state.chunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          if (!hasAcc) {
            acc = chunk[i] as unknown as U;
            hasAcc = true;
          } else {
            acc = callback(acc, chunk[i], globalIndex, proxy);
          }
          globalIndex += 1;
        }
      }
      if (!hasAcc) throw new TypeError('Reduce of empty array with no initial value');
      return acc;
    },
    toJSON(): Stroke[] {
      return toPlainArray(state);
    },
  };

  const proxy = new Proxy(target, {
    get(_target, prop, receiver) {
      if (prop === 'length') return state.totalLength;
      if (typeof prop === 'string') {
        const num = Number(prop);
        if (Number.isInteger(num) && num >= 0 && String(num) === prop) {
          return getStrokeAt(state, num);
        }
      }
      if (Object.hasOwn(methods, prop)) {
        return methods[prop];
      }
      return Reflect.get(_target, prop, receiver);
    },
    has(_target, prop) {
      if (prop === 'length') return true;
      if (typeof prop === 'string') {
        const num = Number(prop);
        if (Number.isInteger(num) && num >= 0 && String(num) === prop) {
          return num < state.totalLength;
        }
      }
      return prop in _target;
    },
    ownKeys(_target) {
      const keys = new Array<string>(state.totalLength + 1);
      for (let i = 0; i < state.totalLength; i += 1) keys[i] = String(i);
      keys[state.totalLength] = 'length';
      return keys;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === 'length') return Reflect.getOwnPropertyDescriptor(_target, 'length');
      if (typeof prop === 'string') {
        const num = Number(prop);
        if (Number.isInteger(num) && num >= 0 && String(num) === prop && num < state.totalLength) {
          return {
            value: getStrokeAt(state, num),
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
      }
      return Reflect.getOwnPropertyDescriptor(_target, prop);
    },
  });

  chunkedStateByView.set(proxy, state);
  return proxy;
}

function buildStateFromFlat(strokes: readonly Stroke[]): ChunkedStrokeState {
  const chunks: Stroke[][] = [];
  for (let offset = 0; offset < strokes.length; offset += STROKE_CHUNK_SIZE) {
    const end = Math.min(offset + STROKE_CHUNK_SIZE, strokes.length);
    const chunk = new Array<Stroke>(end - offset);
    for (let i = 0; i < chunk.length; i += 1) chunk[i] = strokes[offset + i];
    chunks.push(chunk);
  }
  const { chunkOffsets, totalLength, uniformChunkSize } = buildChunkOffsets(chunks);
  return { chunks, chunkOffsets, totalLength, uniformChunkSize };
}

function getOrBuildState(source: readonly Stroke[]): ChunkedStrokeState {
  let state = chunkedStateByView.get(source);
  if (!state) {
    state = buildStateFromFlat(source);
    chunkedStateByView.set(source, state);
  }
  return state;
}

export function isChunkedStrokeView(source: readonly Stroke[] | undefined): boolean {
  return source !== undefined && chunkedStateByView.has(source);
}

export function wrapChunkedStrokes(strokes: readonly Stroke[]): Stroke[] {
  const existing = chunkedStateByView.get(strokes);
  if (existing && !Object.is(strokes, existing)) {
    // If it's already a Proxy view (created by createChunkedStrokeView), return as-is.
    // Plain arrays that were only indexed via getOrBuildState should be wrapped in a Proxy
    // only when explicitly requested.
  }
  const state = buildStateFromFlat(strokes);
  return createChunkedStrokeView(state);
}

export function hasChunkedStrokeId(source: readonly Stroke[] | undefined, id: string): boolean {
  if (!source || source.length === 0) return false;
  return ensureIdIndex(getOrBuildState(source)).has(id);
}

export function getChunkedStrokeIndex(source: readonly Stroke[] | undefined, id: string): number {
  if (!source || source.length === 0) return -1;
  const state = getOrBuildState(source);
  const loc = ensureIdIndex(state).get(id);
  return loc ? state.chunkOffsets[loc.chunkIndex] + loc.offset : -1;
}

export function getChunkedStrokeById(
  source: readonly Stroke[] | undefined,
  id: string,
): { stroke: Stroke; index: number } | undefined {
  if (!source || source.length === 0) return undefined;
  const state = getOrBuildState(source);
  const loc = ensureIdIndex(state).get(id);
  if (!loc) return undefined;
  return {
    stroke: state.chunks[loc.chunkIndex][loc.offset],
    index: state.chunkOffsets[loc.chunkIndex] + loc.offset,
  };
}

export function getChunkedStrokeCount(source: readonly Stroke[] | undefined): number {
  if (!source) return 0;
  const state = chunkedStateByView.get(source);
  return state ? state.totalLength : source.length;
}

function updateChunkIndexEntries(
  idIndex: Map<string, StrokeChunkLocation>,
  chunk: readonly Stroke[],
  chunkIndex: number,
  startOffset = 0,
): void {
  for (let offset = startOffset; offset < chunk.length; offset += 1) {
    idIndex.set(chunk[offset].id, { chunkIndex, offset });
  }
}

/**
 * Applies a positioned stroke diff (`removed`, `inserted`) using copy-on-write chunks
 * and O(1) ID-to-chunk index maintenance, preserving exact z-order parity with `applyChanges`.
 */
export function applyChunkedStrokeChanges(
  previous: readonly Stroke[] | undefined,
  removed: readonly PositionedStroke[],
  inserted: readonly PositionedStroke[],
): Stroke[] {
  if (!removed.length && !inserted.length) {
    if (!previous) return createChunkedStrokeView({ chunks: [], chunkOffsets: [], totalLength: 0, uniformChunkSize: true, idIndex: new Map() });
    return previous as Stroke[];
  }

  const prevState = previous ? getOrBuildState(previous) : {
    chunks: [],
    chunkOffsets: [],
    totalLength: 0,
    uniformChunkSize: true,
    idIndex: new Map<string, StrokeChunkLocation>(),
  };
  const prevIndex = ensureIdIndex(prevState);

  // Fast path 1: Pure append at tail with brand-new IDs.
  if (
    removed.length === 0
    && inserted.length > 0
    && inserted.every(({ entity, index }, pos) => index === prevState.totalLength + pos && !prevIndex.has(entity.id))
  ) {
    const chunks = prevState.chunks.slice();
    const chunkOffsets = prevState.chunkOffsets.slice();
    const idIndex = prevState.idIndex!;
    // Transfer mutable idIndex ownership to the new revision; previous lazily rebuilds if ever queried.
    prevState.idIndex = undefined;
    let uniformChunkSize = prevState.uniformChunkSize;
    let totalLength = prevState.totalLength;

    let lastChunk = chunks.length > 0 ? chunks[chunks.length - 1] : undefined;
    let copiedLast = false;

    for (let i = 0; i < inserted.length; i += 1) {
      const entity = inserted[i].entity;
      if (!lastChunk || lastChunk.length >= STROKE_CHUNK_SIZE) {
        if (lastChunk && lastChunk.length !== STROKE_CHUNK_SIZE) uniformChunkSize = false;
        lastChunk = [entity];
        copiedLast = true;
        const chunkIndex = chunks.length;
        chunks.push(lastChunk);
        chunkOffsets.push(totalLength);
        idIndex.set(entity.id, { chunkIndex, offset: 0 });
      } else {
        if (!copiedLast) {
          lastChunk = lastChunk.slice();
          chunks[chunks.length - 1] = lastChunk;
          copiedLast = true;
        }
        const offset = lastChunk.length;
        lastChunk.push(entity);
        idIndex.set(entity.id, { chunkIndex: chunks.length - 1, offset });
      }
      totalLength += 1;
    }

    return createChunkedStrokeView({ chunks, chunkOffsets, totalLength, uniformChunkSize, idIndex });
  }

  // Fast path 2: Same-ID in-place update(s) (e.g. toggleShapeMaskReveal, saveLocalTranscription).
  if (
    removed.length > 0
    && removed.length === inserted.length
    && removed.every((rem, i) => rem.entity.id === inserted[i].entity.id && rem.index === inserted[i].index)
  ) {
    let allMatched = true;
    const locations: StrokeChunkLocation[] = new Array(removed.length);
    for (let i = 0; i < removed.length; i += 1) {
      const loc = prevIndex.get(removed[i].entity.id);
      if (!loc || prevState.chunkOffsets[loc.chunkIndex] + loc.offset !== removed[i].index) {
        allMatched = false;
        break;
      }
      locations[i] = loc;
    }
    if (allMatched) {
      const chunks = prevState.chunks.slice();
      const copiedChunks = new Set<number>();
      for (let i = 0; i < inserted.length; i += 1) {
        const { chunkIndex, offset } = locations[i];
        if (!copiedChunks.has(chunkIndex)) {
          chunks[chunkIndex] = chunks[chunkIndex].slice();
          copiedChunks.add(chunkIndex);
        }
        chunks[chunkIndex][offset] = inserted[i].entity;
      }
      const idIndex = prevState.idIndex!;
      prevState.idIndex = undefined;
      return createChunkedStrokeView({
        chunks,
        chunkOffsets: prevState.chunkOffsets,
        totalLength: prevState.totalLength,
        uniformChunkSize: prevState.uniformChunkSize,
        idIndex,
      });
    }
  }

  // Fast path 3: Single-stroke removal or single-stroke replacement with slices (eraseStrokeIds(1) / replaceStrokeWithSlices).
  if (removed.length === 1) {
    const rem = removed[0];
    const loc = prevIndex.get(rem.entity.id);
    if (
      loc
      && prevState.chunkOffsets[loc.chunkIndex] + loc.offset === rem.index
      && inserted.every((ins, offset) =>
        ins.index === rem.index + offset && (ins.entity.id === rem.entity.id || !prevIndex.has(ins.entity.id)))
    ) {
      const chunks = prevState.chunks.slice();
      const idIndex = prevState.idIndex!;
      prevState.idIndex = undefined;

      const targetChunk = chunks[loc.chunkIndex].slice();
      const sliceEntities = inserted.map((ins) => ins.entity);
      targetChunk.splice(loc.offset, 1, ...sliceEntities);
      idIndex.delete(rem.entity.id);

      let chunkIndexShiftedFrom = -1;
      if (targetChunk.length === 0) {
        chunks.splice(loc.chunkIndex, 1);
        chunkIndexShiftedFrom = loc.chunkIndex;
      } else if (targetChunk.length > STROKE_CHUNK_SPLIT_THRESHOLD) {
        const splitChunks: Stroke[][] = [];
        for (let start = 0; start < targetChunk.length; start += STROKE_CHUNK_SIZE) {
          splitChunks.push(targetChunk.slice(start, start + STROKE_CHUNK_SIZE));
        }
        chunks.splice(loc.chunkIndex, 1, ...splitChunks);
        chunkIndexShiftedFrom = loc.chunkIndex;
      } else {
        chunks[loc.chunkIndex] = targetChunk;
        updateChunkIndexEntries(idIndex, targetChunk, loc.chunkIndex, loc.offset);
      }

      if (chunkIndexShiftedFrom >= 0) {
        for (let c = chunkIndexShiftedFrom; c < chunks.length; c += 1) {
          updateChunkIndexEntries(idIndex, chunks[c], c, 0);
        }
      }

      const { chunkOffsets, totalLength, uniformChunkSize } = buildChunkOffsets(chunks);
      return createChunkedStrokeView({ chunks, chunkOffsets, totalLength, uniformChunkSize, idIndex });
    }
  }

  // Fast path 3b: Single-stroke insertion at arbitrary index (e.g. undo of single-stroke erase).
  if (
    removed.length === 0
    && inserted.length === 1
    && Number.isInteger(inserted[0].index)
    && inserted[0].index >= 0
    && inserted[0].index <= prevState.totalLength
    && !prevIndex.has(inserted[0].entity.id)
  ) {
    const { entity, index } = inserted[0];
    const loc = index === prevState.totalLength
      ? (prevState.chunks.length > 0
        ? { chunkIndex: prevState.chunks.length - 1, offset: prevState.chunks[prevState.chunks.length - 1].length }
        : { chunkIndex: 0, offset: 0 })
      : locateGlobalIndex(prevState, index);
    if (loc) {
      const chunks = prevState.chunks.slice();
      const idIndex = prevState.idIndex!;
      prevState.idIndex = undefined;
      if (chunks.length === 0) {
        chunks.push([entity]);
        idIndex.set(entity.id, { chunkIndex: 0, offset: 0 });
      } else {
        const targetChunk = chunks[loc.chunkIndex].slice();
        targetChunk.splice(loc.offset, 0, entity);
        if (targetChunk.length > STROKE_CHUNK_SPLIT_THRESHOLD) {
          const splitChunks: Stroke[][] = [];
          for (let start = 0; start < targetChunk.length; start += STROKE_CHUNK_SIZE) {
            splitChunks.push(targetChunk.slice(start, start + STROKE_CHUNK_SIZE));
          }
          chunks.splice(loc.chunkIndex, 1, ...splitChunks);
          for (let c = loc.chunkIndex; c < chunks.length; c += 1) {
            updateChunkIndexEntries(idIndex, chunks[c], c, 0);
          }
        } else {
          chunks[loc.chunkIndex] = targetChunk;
          updateChunkIndexEntries(idIndex, targetChunk, loc.chunkIndex, loc.offset);
        }
      }
      const { chunkOffsets, totalLength, uniformChunkSize } = buildChunkOffsets(chunks);
      return createChunkedStrokeView({ chunks, chunkOffsets, totalLength, uniformChunkSize, idIndex });
    }
  }

  // Fast path 4: Multi-stroke removal only (eraseStrokeIds with multiple IDs, no insertions).
  if (removed.length > 1 && inserted.length === 0) {
    const byChunk = new Map<number, Set<number>>();
    let allFound = true;
    for (let i = 0; i < removed.length; i += 1) {
      const loc = prevIndex.get(removed[i].entity.id);
      if (!loc) {
        allFound = false;
        break;
      }
      let offsets = byChunk.get(loc.chunkIndex);
      if (!offsets) {
        offsets = new Set<number>();
        byChunk.set(loc.chunkIndex, offsets);
      }
      offsets.add(loc.offset);
    }
    if (allFound) {
      const idIndex = prevState.idIndex!;
      prevState.idIndex = undefined;
      for (let i = 0; i < removed.length; i += 1) idIndex.delete(removed[i].entity.id);

      const chunks = prevState.chunks.slice();
      let removedAnyEmptyChunk = false;
      let firstEmptyChunk = chunks.length;
      const survivingChunks: Stroke[][] = [];
      for (let c = 0; c < chunks.length; c += 1) {
        const dropOffsets = byChunk.get(c);
        if (!dropOffsets) {
          survivingChunks.push(chunks[c]);
          continue;
        }
        const filtered: Stroke[] = [];
        const orig = chunks[c];
        for (let offset = 0; offset < orig.length; offset += 1) {
          if (!dropOffsets.has(offset)) filtered.push(orig[offset]);
        }
        if (filtered.length > 0) {
          const newChunkIndex = survivingChunks.length;
          survivingChunks.push(filtered);
          if (!removedAnyEmptyChunk) updateChunkIndexEntries(idIndex, filtered, newChunkIndex, 0);
        } else {
          if (!removedAnyEmptyChunk) {
            removedAnyEmptyChunk = true;
            firstEmptyChunk = survivingChunks.length;
          }
        }
      }

      if (removedAnyEmptyChunk) {
        for (let c = firstEmptyChunk; c < survivingChunks.length; c += 1) {
          updateChunkIndexEntries(idIndex, survivingChunks[c], c, 0);
        }
      }

      const { chunkOffsets, totalLength, uniformChunkSize } = buildChunkOffsets(survivingChunks);
      return createChunkedStrokeView({ chunks: survivingChunks, chunkOffsets, totalLength, uniformChunkSize, idIndex });
    }
  }

  // General path: Exact parity with `applyChanges` semantics for arbitrary multi-chunk edits,
  // undo/redo re-insertions, or out-of-order indices, outputting a fresh chunked store.
  const replacedIds = new Set<string>();
  for (let i = 0; i < removed.length; i += 1) replacedIds.add(removed[i].entity.id);
  for (let i = 0; i < inserted.length; i += 1) replacedIds.add(inserted[i].entity.id);

  // Fast check: if all inserted indices are strictly ascending integers >= 0, stream directly into chunks
  // without allocating intermediate flat `survivors` + `result` arrays.
  let monotonicInserted = true;
  for (let i = 0; i < inserted.length; i += 1) {
    const idx = inserted[i].index;
    if (!Number.isInteger(idx) || idx < 0 || (i > 0 && idx <= inserted[i - 1].index)) {
      monotonicInserted = false;
      break;
    }
  }

  if (monotonicInserted) {
    const chunks: Stroke[][] = [];
    let currentChunk: Stroke[] = [];
    let resultLength = 0;
    const pushOut = (stroke: Stroke) => {
      if (currentChunk.length >= STROKE_CHUNK_SIZE) {
        chunks.push(currentChunk);
        currentChunk = [];
      }
      currentChunk.push(stroke);
      resultLength += 1;
    };

    let insPos = 0;
    for (let c = 0; c < prevState.chunks.length; c += 1) {
      const chunk = prevState.chunks[c];
      for (let i = 0; i < chunk.length; i += 1) {
        const item = chunk[i];
        if (replacedIds.has(item.id)) continue;
        while (insPos < inserted.length && inserted[insPos].index <= resultLength) {
          pushOut(inserted[insPos++].entity);
        }
        pushOut(item);
      }
    }
    while (insPos < inserted.length) {
      pushOut(inserted[insPos++].entity);
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    const { chunkOffsets, totalLength, uniformChunkSize } = buildChunkOffsets(chunks);
    const idIndex = buildIdIndex(chunks);
    return createChunkedStrokeView({ chunks, chunkOffsets, totalLength, uniformChunkSize, idIndex });
  }

  // Fallback for non-monotonic or negative indices (exact splice parity with applyChanges).
  const survivors: Stroke[] = [];
  for (let c = 0; c < prevState.chunks.length; c += 1) {
    const chunk = prevState.chunks[c];
    for (let i = 0; i < chunk.length; i += 1) {
      if (!replacedIds.has(chunk[i].id)) survivors.push(chunk[i]);
    }
  }
  const result: Stroke[] = [];
  let survivorIndex = 0;
  for (let position = 0; position < inserted.length; position += 1) {
    const { entity, index } = inserted[position];
    if (index < result.length || index < 0 || !Number.isInteger(index)) {
      while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
      for (let remaining = position; remaining < inserted.length; remaining += 1) {
        result.splice(inserted[remaining].index, 0, inserted[remaining].entity);
      }
      return wrapChunkedStrokes(result);
    }
    const targetSurvivors = Math.min(index - result.length, survivors.length - survivorIndex);
    for (let count = 0; count < targetSurvivors; count += 1) result.push(survivors[survivorIndex++]);
    result.push(entity);
  }
  while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
  return wrapChunkedStrokes(result);
}
