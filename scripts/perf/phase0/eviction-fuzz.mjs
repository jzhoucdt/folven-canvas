import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, writeJson } from '../common.mjs';
import { LAYERS, mulberry32 } from './corpus-generator.mjs';

const CELL = 1024;
const HALO = 64;
const COLORS = ['#24314d', '#386f6a', '#934444', '#825719'];
const OPERATIONS = ['create', 'mutate', 'delete', 'undo', 'redo', 'selectionTransform', 'hitTest', 'roundTripSerialize'];

function layerCounts() {
  return Object.fromEntries(LAYERS.map((layer) => [layer, 0]));
}

function keyAt(x, y) {
  return `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
}

function geometry(stroke) {
  const [x0, y0] = stroke.points[0];
  const home = keyAt(x0, y0);
  const xs = stroke.points.map(([x]) => x);
  const ys = stroke.points.map(([, y]) => y);
  const padding = stroke.width / 2 + 2;
  const paddedBbox = [Math.min(...xs) - padding, Math.min(...ys) - padding, Math.max(...xs) + padding, Math.max(...ys) + padding];
  const cellX = Math.floor(x0 / CELL) * CELL;
  const cellY = Math.floor(y0 / CELL) * CELL;
  const [left, top, right, bottom] = paddedBbox;
  const oversized = left < cellX - HALO || top < cellY - HALO || right > cellX + CELL + HALO || bottom > cellY + CELL + HALO;
  return { ...stroke, home, paddedBbox, oversized };
}

// The backing file stores chunk bodies and operation history. The resident
// catalog holds only byte ranges, chunk headers and spatial/identity indexes.
class ChunkFile {
  constructor(path) {
    this.path = path;
    this.fd = openSync(path, 'wx+');
    this.end = 0;
  }

  append(value) {
    const bytes = Buffer.from(JSON.stringify(value));
    const range = { offset: this.end, length: bytes.length };
    let written = 0;
    while (written < bytes.length) {
      const count = writeSync(this.fd, bytes, written, bytes.length - written, this.end + written);
      assert(count > 0, 'Chunk write made no progress');
      written += count;
    }
    this.end += bytes.length;
    return range;
  }

  read({ offset, length }) {
    const bytes = Buffer.allocUnsafe(length);
    let received = 0;
    while (received < length) {
      const count = readSync(this.fd, bytes, received, length - received, offset + received);
      assert(count > 0, 'Unexpected end of chunk file');
      received += count;
    }
    return JSON.parse(bytes.toString());
  }

  reopen() {
    const previousFd = this.fd;
    this.fd = openSync(this.path, 'r+');
    closeSync(previousFd);
  }
}

function emptyHeader() {
  return { lastRid: 0, committedRev: 0, layerCounts: layerCounts(), liveCount: 0, tombstoneCount: 0, range: null };
}

class ChunkStore {
  constructor(file, catalog = {}) {
    this.file = file;
    this.headers = new Map(catalog.headers);
    this.locations = new Map(catalog.locations);
    this.oversizedIndex = new Set(catalog.oversizedIndex);
    this.boardMeta = catalog.boardMeta ?? { committedRev: 0, layerCounts: layerCounts() };
    this.undoStack = catalog.undoStack ?? [];
    this.redoStack = catalog.redoStack ?? [];
    this.tombstonesStaged = catalog.tombstonesStaged ?? 0;
    this.tombstonesReclaimed = catalog.tombstonesReclaimed ?? 0;
    this.loaded = new Map();
  }

  state(key) {
    if (!this.headers.get(key)?.liveCount) return 'empty';
    return this.loaded.has(key) ? 'loaded' : 'unloaded';
  }

  load(key) {
    let records = this.loaded.get(key);
    if (records) return records;
    const range = this.headers.get(key)?.range;
    records = new Map(range ? this.file.read(range) : []);
    this.loaded.set(key, records);
    return records;
  }

  get(id) {
    const key = this.locations.get(id);
    return key === undefined ? undefined : this.load(key).get(id)?.stroke;
  }

  evict() {
    const bufferCount = this.loaded.size;
    this.loaded.clear();
    return bufferCount;
  }

  catalog() {
    return {
      headers: [...this.headers],
      locations: [...this.locations],
      oversizedIndex: [...this.oversizedIndex],
      boardMeta: this.boardMeta,
      undoStack: this.undoStack,
      redoStack: this.redoStack,
      tombstonesStaged: this.tombstonesStaged,
      tombstonesReclaimed: this.tombstonesReclaimed,
    };
  }

  edit(command, remember = true) {
    let changes;
    let allocation;
    if (command.op === 'create') {
      const stroke = geometry(command.stroke);
      const sequence = (this.headers.get(stroke.home)?.lastRid ?? 0) + 1;
      // The allocation namespace stays with a rid when its stroke changes home.
      stroke.rid = `${stroke.home}#${sequence}`;
      allocation = { key: stroke.home, sequence };
      changes = [{ before: null, after: stroke }];
    } else if (command.op === 'selectionTransform') {
      changes = this.chunkTransform(command);
    } else {
      const before = this.get(command.id);
      assert(before, `Missing stroke ${command.id}`);
      const after = command.op === 'delete' ? null : geometry({ ...before, ...command.patch });
      changes = [{ before, after }];
    }

    const entry = remember ? this.file.append(changes) : null;
    this.commit(changes, allocation);
    if (entry) {
      this.undoStack.push(entry);
      this.redoStack.length = 0;
    }
  }

  chunkTransform({ ids, origin, scale, delta }) {
    return ids.map((id) => {
      const before = this.get(id);
      assert(before, `Missing selection stroke ${id}`);
      const points = before.points.map(([x, y]) => [
        origin[0] + (x - origin[0]) * scale + delta[0],
        origin[1] + (y - origin[1]) * scale + delta[1],
      ]);
      return { before, after: geometry({ ...before, points, width: before.width * scale }) };
    });
  }

  applyHistory(direction) {
    const undo = direction === 'undo';
    const source = undo ? this.undoStack : this.redoStack;
    const target = undo ? this.redoStack : this.undoStack;
    const entry = source.at(-1);
    if (!entry) return false;
    const changes = this.file.read(entry);
    this.commit(undo ? changes.map(({ before, after }) => ({ before: after, after: before })) : changes);
    source.pop();
    target.push(entry);
    return true;
  }

  commit(changes, allocation) {
    const committedRev = this.boardMeta.committedRev + 1;
    const counts = { ...this.boardMeta.layerCounts };
    const staging = new Map();
    let tombstonesReclaimed = 0;
    let tombstonesStaged = 0;

    function stage(store, key) {
      if (!staging.has(key)) staging.set(key, new Map(store.load(key)));
      return staging.get(key);
    }

    // Publish a retirement before reclaiming its bytes in a later revision.
    for (const [key, header] of this.headers) {
      if (header.tombstoneCount === 0) continue;
      const records = stage(this, key);
      for (const [id, record] of records) {
        if (record.retiredRev === undefined) continue;
        records.delete(id);
        tombstonesReclaimed += 1;
      }
    }

    for (const { before, after } of changes) {
      if (before) {
        counts[before.layer] -= 1;
        if (!after || before.home !== after.home) {
          stage(this, before.home).set(before.strokeId, { retiredRev: committedRev });
          tombstonesStaged += 1;
        }
      }
      if (after) {
        counts[after.layer] += 1;
        stage(this, after.home).set(after.strokeId, { stroke: after });
      }
    }

    const headers = new Map();
    for (const [key, records] of staging) {
      const header = emptyHeader();
      header.lastRid = allocation?.key === key ? allocation.sequence : (this.headers.get(key)?.lastRid ?? 0);
      header.committedRev = committedRev;
      for (const record of records.values()) {
        if (record.stroke) {
          header.liveCount += 1;
          header.layerCounts[record.stroke.layer] += 1;
        } else {
          header.tombstoneCount += 1;
        }
      }
      header.range = records.size > 0 ? this.file.append([...records]) : null;
      headers.set(key, header);
    }

    // No live header or index is changed until the whole edit is staged.
    for (const [key, header] of headers) {
      this.headers.set(key, header);
      this.loaded.set(key, staging.get(key));
    }
    for (const { before, after } of changes) {
      const id = (after ?? before).strokeId;
      if (after) this.locations.set(id, after.home);
      else this.locations.delete(id);
      if (after?.oversized) this.oversizedIndex.add(id);
      else this.oversizedIndex.delete(id);
    }
    this.boardMeta = { committedRev, layerCounts: counts };
    this.tombstonesStaged += tombstonesStaged;
    this.tombstonesReclaimed += tombstonesReclaimed;
  }

  hitTest(x, y) {
    const candidates = new Set(this.oversizedIndex);
    for (let cy = Math.floor((y - HALO) / CELL); cy <= Math.floor((y + HALO) / CELL); cy += 1) {
      for (let cx = Math.floor((x - HALO) / CELL); cx <= Math.floor((x + HALO) / CELL); cx += 1) {
        const key = `${cx},${cy}`;
        if (this.state(key) === 'empty') continue;
        for (const [id, record] of this.load(key)) {
          if (record.stroke) candidates.add(id);
        }
      }
    }
    const hits = [];
    for (const id of candidates) {
      const stroke = this.get(id);
      if (touchesStroke(stroke, x, y)) hits.push(stroke);
    }
    return hits.sort((a, b) => b.zOrder - a.zOrder).map((stroke) => stroke.strokeId);
  }
}

function touchesStroke({ paddedBbox, points, width }, x, y) {
  const [left, top, right, bottom] = paddedBbox;
  if (x < left || x > right || y < top || y > bottom) return false;
  for (let i = 0; i < points.length; i += 1) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1] ?? points[i];
    const dx = bx - ax;
    const dy = by - ay;
    const squaredLength = dx * dx + dy * dy;
    const projection = squaredLength ? ((x - ax) * dx + (y - ay) * dy) / squaredLength : 0;
    const t = Math.max(0, Math.min(1, projection));
    if (Math.hypot(x - (ax + dx * t), y - (ay + dy * t)) <= width / 2) return true;
  }
  return false;
}

// The oracle stores whole-board snapshots for undo and scans all strokes for
// hits. It does not use the chunk store's geometry, files or spatial index.
class Oracle {
  strokes = new Map();
  allocations = new Map();
  committedRev = 0;
  undoStack = [];
  redoStack = [];

  edit(command, remember = true) {
    if (remember) {
      this.undoStack.push(new Map(this.strokes));
      this.redoStack.length = 0;
    }
    this.committedRev += 1;
    if (command.op === 'delete') {
      this.strokes.delete(command.id);
    } else if (command.op === 'create') {
      const { stroke } = command;
      const [x, y] = stroke.points[0];
      const birth = [Math.floor(x / 1024), Math.floor(y / 1024)].join(',');
      const next = (this.allocations.get(birth) ?? 0) + 1;
      this.allocations.set(birth, next);
      this.strokes.set(stroke.strokeId, { ...stroke, rid: `${birth}#${next}` });
    } else if (command.op === 'mutate') {
      this.strokes.set(command.id, { ...this.strokes.get(command.id), ...command.patch });
    } else {
      const { ids, origin, scale, delta } = command;
      for (const id of ids) {
        const stroke = this.strokes.get(id);
        const points = stroke.points.map((point) => point.map((value, axis) => origin[axis] + (value - origin[axis]) * scale + delta[axis]));
        this.strokes.set(id, { ...stroke, points, width: stroke.width * scale });
      }
    }
  }

  applyHistory(direction) {
    const undo = direction === 'undo';
    const source = undo ? this.undoStack : this.redoStack;
    const target = undo ? this.redoStack : this.undoStack;
    if (!source.length) return false;
    target.push(this.strokes);
    this.strokes = source.pop();
    this.committedRev += 1;
    return true;
  }

  hitTest(x, y) {
    const hits = [];
    for (const stroke of this.strokes.values()) {
      const limit = (stroke.width / 2) ** 2;
      const points = stroke.points;
      const hit = points.some(([ax, ay], i) => {
        const distance = (x - ax) ** 2 + (y - ay) ** 2;
        if (distance <= limit) return true;
        if (i === 0) return false;
        const [bx, by] = points[i - 1];
        const dx = bx - ax;
        const dy = by - ay;
        const length = dx * dx + dy * dy;
        const projection = (x - ax) * dx + (y - ay) * dy;
        const cross = (x - ax) * dy - (y - ay) * dx;
        return projection > 0 && projection < length && cross * cross <= limit * length;
      });
      if (hit) hits.push(stroke);
    }
    return hits.sort((a, b) => b.zOrder - a.zOrder).map((stroke) => stroke.strokeId);
  }
}

function oraclePlacement({ points, width }) {
  const [startX, startY] = points[0];
  const cell = [Math.floor(startX / 1024), Math.floor(startY / 1024)];
  const padding = 2 + width / 2;
  const paddedBbox = [Infinity, Infinity, -Infinity, -Infinity];
  let oversized = false;
  for (const [x, y] of points) {
    paddedBbox[0] = Math.min(paddedBbox[0], x - padding);
    paddedBbox[1] = Math.min(paddedBbox[1], y - padding);
    paddedBbox[2] = Math.max(paddedBbox[2], x + padding);
    paddedBbox[3] = Math.max(paddedBbox[3], y + padding);
    const inside = [x, y].every((value, axis) => {
      const local = value - cell[axis] * 1024;
      return local >= padding - 64 && local <= 1088 - padding;
    });
    oversized ||= !inside;
  }
  return { home: cell.join(','), paddedBbox, oversized };
}

function audit(store, oracle, forced) {
  const strokes = [];
  const indexed = new Set();
  const rids = new Set();
  const counts = layerCounts();
  let tombstones = 0;
  assert.equal(store.boardMeta.committedRev, oracle.committedRev, 'Board revision');
  assert.equal(store.locations.size, oracle.strokes.size, 'Stroke index size');
  assert.equal(store.undoStack.length, oracle.undoStack.length, 'Undo depth');
  assert.equal(store.redoStack.length, oracle.redoStack.length, 'Redo depth');
  for (const key of oracle.allocations.keys()) assert(store.headers.has(key), `Missing allocation header for ${key}`);

  for (const [key, header] of store.headers) {
    const headerCounts = layerCounts();
    let live = 0;
    let retired = 0;
    assert.equal(header.lastRid, oracle.allocations.get(key) ?? 0, `Allocation high-water mark for ${key}`);
    assert(header.committedRev > 0 && header.committedRev <= oracle.committedRev, `Chunk revision for ${key}`);
    if (header.liveCount === 0) assert.equal(store.state(key), 'empty', `Durable empty chunk ${key}`);
    else if (forced) assert.equal(store.state(key), 'unloaded', `Evicted chunk ${key}`);

    for (const [id, record] of store.load(key)) {
      if (!record.stroke) {
        assert.equal(record.retiredRev, store.boardMeta.committedRev, `Tombstone revision for ${id}`);
        assert.notEqual(store.locations.get(id), key, `Retired location for ${id}`);
        retired += 1;
        continue;
      }
      const stored = record.stroke;
      const truth = oracle.strokes.get(id);
      assert(truth, `Unexpected stroke ${id}`);
      assert.equal(store.locations.get(id), key, `Home index for ${id}`);
      assert.equal(stored.home, key, `Storage cell for ${id}`);
      assert.equal(store.get(id), stored, `Indexed read for ${id}`);
      assert.equal(stored.strokeId, id, `Stroke ID for ${id}`);
      assert.equal(stored.rid, truth.rid, `Record ID for ${id}`);
      assert.equal(stored.zOrder, truth.zOrder, `Z-order for ${id}`);
      assert(!rids.has(stored.rid), `Reused record ID ${stored.rid}`);
      rids.add(stored.rid);
      const expected = { ...truth, ...oraclePlacement(truth) };
      assert.deepEqual(stored, expected, `Stroke data for ${id}`);
      if (expected.oversized) indexed.add(id);
      headerCounts[stored.layer] += 1;
      live += 1;
      strokes.push(expected);
    }

    assert.deepEqual(header.layerCounts, headerCounts, `Layer counts for ${key}`);
    assert.equal(header.liveCount, live, `Live record count for ${key}`);
    assert.equal(header.tombstoneCount, retired, `Tombstone count for ${key}`);
    tombstones += retired;
    for (const layer of LAYERS) counts[layer] += headerCounts[layer];
    if (forced) store.loaded.delete(key);
  }

  assert.equal(strokes.length, oracle.strokes.size, 'Live stroke count');
  assert.equal(store.tombstonesStaged - store.tombstonesReclaimed, tombstones, 'Tombstone ledger');
  assert.deepEqual(store.boardMeta.layerCounts, counts, 'Board layer counts');
  assert.deepEqual(store.oversizedIndex, indexed, 'Oversized index');
  return strokes;
}

function workload(seed) {
  const random = mulberry32(seed);
  const int = (n) => Math.floor((random() / 4294967296) * n);
  const pick = (values) => values[int(values.length)];
  let nextId = 1;

  function create(points, width = 4) {
    const zOrder = nextId++;
    return { op: 'create', stroke: { strokeId: `stroke-${zOrder}`, zOrder, points, width, color: pick(COLORS), layer: pick(LAYERS) } };
  }

  function randomCreate() {
    const x = (int(9) - 4) * CELL + 100 + int(600);
    const y = (int(5) - 2) * CELL + 100 + int(600);
    const run = int(5) === 0 ? 1400 + int(400) : 30 + int(155);
    return create([[x, y], [x + Math.floor(run / 2), y + int(30)], [x + run, y + int(60)]], 2 + int(8));
  }

  function randomOperation(oracle) {
    const ids = [...oracle.strokes.keys()];
    const op = pick([...OPERATIONS, 'create', 'selectionTransform']);
    if (op === 'create' || (ids.length === 0 && ['mutate', 'delete', 'selectionTransform'].includes(op))) return randomCreate();
    const id = pick(ids);
    if (op === 'mutate') {
      const stroke = oracle.strokes.get(id);
      const shift = pick([-1050, -9, 8, 1060]);
      const points = stroke.points.map(([x, y], index) => [x + shift, y + index]);
      return { op, id, patch: { points, color: pick(COLORS.filter((color) => color !== stroke.color)), layer: pick(LAYERS.filter((layer) => layer !== stroke.layer)) } };
    }
    if (op === 'selectionTransform') {
      const second = pick(ids);
      return { op, ids: [...new Set([id, second])], origin: oracle.strokes.get(id).points[0], scale: pick([0.5, 1, 2]), delta: [pick([-1100, 1050]), int(81) - 40] };
    }
    if (op === 'hitTest') {
      const [x, y] = id && int(3) !== 0 ? pick(oracle.strokes.get(id).points) : [int(9000) - 4500, int(5000) - 2500];
      return { op, x, y };
    }
    return { op, id };
  }

  function* hardeningCommands() {
    const first = create([[940, 128], [960, 144], [980, 136]]);
    const second = create([[-74, 145], [-60, 148], [-45, 155]]);
    const ids = [first.stroke.strokeId, second.stroke.strokeId];
    const [id] = ids;
    yield first;
    yield second;
    yield { op: 'selectionTransform', ids, origin: [940, 128], scale: 32, delta: [160, 20] };
    yield { op: 'selectionTransform', ids, origin: [1100, 148], scale: 1 / 32, delta: [-160, -20] };
    yield { op: 'undo' };
    yield { op: 'redo' };
    yield { op: 'mutate', id, patch: { points: [[940, 130], [990, 145], [2260, 157]], color: '#934444', layer: 'layer-notes' } };
    yield { op: 'hitTest', x: 2260, y: 157 };
    yield { op: 'roundTripSerialize' };
    yield { op: 'delete', id };
    yield { op: 'undo' };
    yield { op: 'redo' };
    yield create([[140, 670], [530, 694], [1380, 705]], 12);
  }

  return { randomCreate, randomOperation, hardeningCommands };
}

function checkInteger(name, input, min, max = Number.MAX_SAFE_INTEGER) {
  const value = typeof input === 'string' && input.trim() !== '' ? Number(input) : input;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}: ${input}`);
  return value;
}

export function runEvictionFuzz({ ops = 250, seed = 42, evictAfterEveryOp = false, initialStrokes = 32 } = {}) {
  ops = checkInteger('ops', ops, 0);
  seed = checkInteger('seed', seed, 0, 0xffffffff);
  initialStrokes = checkInteger('initial-strokes', initialStrokes, 0);
  if (typeof evictAfterEveryOp !== 'boolean') throw new Error('Invalid evict-after-every-op flag');

  const dir = mkdtempSync(join(tmpdir(), 'phase0-eviction-'));
  const path = join(dir, 'chunks.log');
  let file;
  try {
    file = new ChunkFile(path);
    let store = new ChunkStore(file);
    const oracle = new Oracle();
    const { randomCreate, randomOperation, hardeningCommands } = workload(seed);
    const operationCounts = Object.fromEntries(OPERATIONS.map((op) => [op, 0]));
    const transitions = { normalToOversized: 0, oversizedToNormal: 0, homesChanged: 0 };
    const selectionTransitions = { normalToOversized: 0, oversizedToNormal: 0, homesChanged: 0 };
    const historyApplied = { undo: 0, redo: 0 };
    let forcedEvictions = 0;
    let evictedChunkBuffers = 0;
    let emptyChunkChecks = 0;
    let unloadedChunkChecks = 0;

    for (let i = 0; i < initialStrokes; i += 1) {
      const command = randomCreate();
      store.edit(command, false);
      oracle.edit(command, false);
      if (evictAfterEveryOp) store.evict();
    }
    let finalStrokes = audit(store, oracle, evictAfterEveryOp);
    const scheduled = hardeningCommands();

    for (let i = 0; i < ops; i += 1) {
      const command = scheduled.next().value ?? randomOperation(oracle);
      const { op } = command;
      operationCounts[op] += 1;
      const before = new Map(finalStrokes.map((stroke) => [stroke.strokeId, stroke]));

      if (op === 'undo' || op === 'redo') {
        const applied = store.applyHistory(op);
        assert.equal(applied, oracle.applyHistory(op), `${op} availability`);
        if (applied) historyApplied[op] += 1;
      } else if (op === 'roundTripSerialize') {
        const catalog = store.catalog();
        const checkpoint = file.append(catalog);
        file.reopen();
        store = new ChunkStore(file, file.read(checkpoint));
        assert.deepEqual(store.catalog(), catalog, 'Reopened catalog round trip');
      } else if (op === 'hitTest') {
        assert.deepEqual(store.hitTest(command.x, command.y), oracle.hitTest(command.x, command.y), 'Hit-test parity');
      } else {
        store.edit(command);
        oracle.edit(command);
      }

      if (evictAfterEveryOp) {
        evictedChunkBuffers += store.evict();
        forcedEvictions += 1;
        assert.equal(store.loaded.size, 0, `Loaded buffers after ${op}`);
        for (const key of store.headers.keys()) {
          if (store.state(key) === 'empty') emptyChunkChecks += 1;
          else unloadedChunkChecks += 1;
        }
      }

      try {
        finalStrokes = audit(store, oracle, evictAfterEveryOp);
      } catch (cause) {
        throw new Error(`Invariant failure after op ${i + 1} (${op}), seed ${seed}`, { cause });
      }
      for (const stroke of finalStrokes) {
        const previous = before.get(stroke.strokeId);
        if (!previous) continue;
        const changes = [];
        if (previous.home !== stroke.home) changes.push('homesChanged');
        if (previous.oversized !== stroke.oversized) changes.push(stroke.oversized ? 'normalToOversized' : 'oversizedToNormal');
        for (const field of changes) {
          transitions[field] += 1;
          if (op === 'selectionTransform') selectionTransitions[field] += 1;
        }
      }
      if (evictAfterEveryOp) assert.equal(store.loaded.size, 0, `Loaded buffers after auditing ${op}`);
    }

    if (ops >= 4) {
      assert(selectionTransitions.normalToOversized > 0, 'Missing normal to oversized selection transition');
      assert(selectionTransitions.oversizedToNormal > 0, 'Missing oversized to normal selection transition');
      assert(selectionTransitions.homesChanged > 0, 'Missing cross-chunk selection transform');
    }

    const finalDigest = createHash('sha256').update(JSON.stringify({
      strokes: finalStrokes.sort((a, b) => a.zOrder - b.zOrder),
      boardMeta: store.boardMeta,
      allocations: [...oracle.allocations].sort(),
    })).digest('hex');

    return {
      ops, seed, evictAfterEveryOp, initialStrokes,
      finalStrokeCount: finalStrokes.length,
      finalOversizedCount: store.oversizedIndex.size,
      finalDigest,
      zeroDataLoss: true,
      zeroIdDrift: true,
      invariantChecks: ops,
      boardMeta: store.boardMeta,
      ...transitions,
      selectionTransitions,
      operationCounts,
      historyApplied,
      forcedEvictions,
      evictedChunkBuffers,
      emptyChunkChecks,
      unloadedChunkChecks,
      tombstonesStaged: store.tombstonesStaged,
      tombstonesReclaimed: store.tombstonesReclaimed,
    };
  } finally {
    if (file) {
      closeSync(file.fd);
      unlinkSync(path);
    }
    rmdirSync(dir);
  }
}

export function parseEvictionFuzzArgs(argv) {
  const args = parseArgs(argv);
  if (args.help === true) return { help: true };
  const valid = new Set(['ops', 'seed', 'initial-strokes', 'evict-after-every-op', 'out']);
  for (const key of Object.keys(args)) {
    if (!valid.has(key)) throw new Error(`Unknown option --${key}`);
  }
  if (args['evict-after-every-op'] !== undefined && args['evict-after-every-op'] !== true) {
    throw new Error('Use --evict-after-every-op without a value');
  }
  if (args.out !== undefined && (typeof args.out !== 'string' || !args.out.trim())) throw new Error('Missing output path');
  return {
    ops: checkInteger('ops', args.ops ?? 250, 0),
    seed: checkInteger('seed', args.seed ?? 42, 0, 0xffffffff),
    initialStrokes: checkInteger('initial-strokes', args['initial-strokes'] ?? 32, 0),
    evictAfterEveryOp: args['evict-after-every-op'] === true,
    out: args.out,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseEvictionFuzzArgs(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node scripts/perf/phase0/eviction-fuzz.mjs [--evict-after-every-op] [--ops N] [--seed N] [--initial-strokes N] [--out FILE]');
    } else {
      const report = runEvictionFuzz(args);
      if (args.out) writeJson(args.out, report);
      console.log(JSON.stringify(report, null, 2));
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
