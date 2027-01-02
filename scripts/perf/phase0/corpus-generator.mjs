const CHUNK_SIZE = 1024;
const HOME_PADDING = 64;
const PAGE_CHUNKS_X = 2;
const PAGE_CHUNKS_Y = 3;
const CHUNKS_PER_PAGE = PAGE_CHUNKS_X * PAGE_CHUNKS_Y;
const PAGE_STRIDE_X = PAGE_CHUNKS_X + 1;
const PAGE_STRIDE_Y = PAGE_CHUNKS_Y + 1;
const STROKES_PER_PAGE = 1200;
const MAX_PAGES = 16_384;
const DEFAULT_BATCH_SIZE = 4096;
const WORDS_PER_STROKE = 5;

export const BASE_EPOCH = 1_700_000_000_000;
export const CORPUS_PRESETS = Object.freeze({ '18.5k': 18_500, '100k': 100_000, '1m': 1_000_000, '10m': 10_000_000 });
export const BRUSHES = Object.freeze(['gel', 'fountain', 'ballpoint', 'engineering', 'highlighter', 'pencil', 'watercolor', 'charcoal']);
export const LAYERS = Object.freeze(['layer-base', 'layer-ink', 'layer-highlight', 'layer-notes', 'layer-annotations', 'layer-draft']);
const SUBJECTS = Object.freeze(['linear-algebra', 'math-1']);
const MEDIA_TYPES = Object.freeze(['pageFrame', 'clip', 'image', 'spatialLink', 'note']);
const INK_COLORS = ['#24324a', '#273f71', '#2c5e63', '#654275', '#b04d4d'];
const MARKER_COLORS = ['#f2ce4a', '#78d4a0', '#ef93b1', '#92b5ec'];
const BRUSH_WIDTHS = [2.4, 3.2, 1.6, 1.8, 18, 2.8, 9, 5.6];
const MIN_POINTS = [8, 10, 7, 5, 12, 12, 15, 10];
const POINT_SPAN = [24, 30, 20, 24, 28, 25, 31, 30];
const NATIVE_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// Keep the streaming APIs importable on the benchmark's browser origin.
const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
const createHash = isNode ? (await import('node:crypto')).createHash : null;

/** Mulberry32, returning raw unsigned words for reproducible integer sampling. */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (value ^ (value >>> 14)) >>> 0;
  };
}

function integer(value, label, minimum = 1) {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new RangeError(`${label} must be a safe integer greater than or equal to ${minimum}`);
  }
  return parsed;
}

export function parseCorpusSize(value) {
  if (Object.hasOwn(CORPUS_PRESETS, value)) return CORPUS_PRESETS[value];
  return integer(value, 'Stroke count');
}

function resolveOptions({ preset, count, seed = 42, batchSize = DEFAULT_BATCH_SIZE, mode = 'summary' } = {}) {
  if (preset !== undefined && !Object.hasOwn(CORPUS_PRESETS, preset)) {
    throw new Error(`Unknown corpus preset ${preset}. Choose ${Object.keys(CORPUS_PRESETS).join(', ')}.`);
  }
  if (preset !== undefined && count !== undefined) throw new Error('Choose either --preset or --count');
  if (mode !== 'summary' && mode !== 'full') throw new Error('Mode must be summary or full');
  const strokeCount = count === undefined ? CORPUS_PRESETS[preset ?? '18.5k'] : integer(count, 'Stroke count');
  if (strokeCount > Number.MAX_SAFE_INTEGER - BASE_EPOCH) throw new RangeError('Stroke count exceeds the timestamp range');
  return {
    count: strokeCount,
    seed: integer(seed, 'Seed', Number.MIN_SAFE_INTEGER) >>> 0,
    batchSize: integer(batchSize, 'Batch size'),
    mode,
  };
}

function layoutForCount(count) {
  const pageCount = Math.min(MAX_PAGES, Math.ceil(count / STROKES_PER_PAGE));
  const pageColumns = Math.min(pageCount, Math.ceil(Math.sqrt(pageCount * 1.25)));
  const pageRows = Math.ceil(pageCount / pageColumns);
  return {
    pageCount,
    pageColumns,
    pageRows,
    pageStrideX: PAGE_STRIDE_X,
    pageStrideY: PAGE_STRIDE_Y,
    chunkSize: CHUNK_SIZE,
    boardWidth: (pageColumns * PAGE_STRIDE_X - 1) * CHUNK_SIZE,
    boardHeight: (pageRows * PAGE_STRIDE_Y - 1) * CHUNK_SIZE,
  };
}

export function corpusLayout(options) {
  return {
    ...layoutForCount(resolveOptions(options).count),
    strokesPerPage: STROKES_PER_PAGE,
    chunksPerPage: CHUNKS_PER_PAGE,
    wordsPerStroke: WORDS_PER_STROKE,
  };
}

const LOCAL_PAGE_FRAME = { type: 'pageFrame', dx: 96, dy: 64, width: 1856, height: 2944 };
const LOCAL_CLIP = { type: 'clip', dx: 1120, dy: 266, width: 688, height: 360 };
const LOCAL_IMAGE = { type: 'image', dx: 224, dy: 1264, width: 544, height: 398 };
const LOCAL_LINK = { type: 'spatialLink', dx: 1376, dy: 2224, width: 248, height: 48 };
const LOCAL_NOTE = { type: 'note', dx: 1232, dy: 1312, width: 524, height: 180 };

function* mediaForLayout(layout, seed) {
  const random = mulberry32(seed ^ 0x8bd31f6b);
  for (let pageIndex = 0; pageIndex < layout.pageCount; pageIndex += 1) {
    const pageX = (pageIndex % layout.pageColumns) * PAGE_STRIDE_X * CHUNK_SIZE;
    const pageY = Math.floor(pageIndex / layout.pageColumns) * PAGE_STRIDE_Y * CHUNK_SIZE;
    const sample = random();
    const media = [LOCAL_PAGE_FRAME];
    if (pageIndex === 0 || sample % 3 !== 0) media.push(LOCAL_CLIP);
    if (pageIndex === 0 || (sample >>> 4) % 5 === 0) media.push(LOCAL_IMAGE);
    if (pageIndex === 0 || (sample >>> 8) % 3 === 0) media.push(LOCAL_LINK);
    if (pageIndex === 0 || (sample >>> 12) % 4 !== 0) media.push(LOCAL_NOTE);
    for (const { type, dx, dy, width, height } of media) {
      const x = pageX + dx;
      const y = pageY + dy;
      yield {
        type,
        id: `${type}-${pageIndex + 1}`,
        pageIndex,
        subject: SUBJECTS[pageIndex % SUBJECTS.length],
        cx: Math.floor(x / CHUNK_SIZE),
        cy: Math.floor(y / CHUNK_SIZE),
        x,
        y,
        width,
        height,
      };
    }
  }
}

export function* streamCorpusMedia(options) {
  const { count, seed } = resolveOptions(options);
  yield* mediaForLayout(layoutForCount(count), seed);
}

function chooseBrush(roll, longStroke) {
  if (longStroke && roll < 70) return 4;
  if (roll < 26) return 0;
  if (roll < 42) return 1;
  if (roll < 59) return 2;
  if (roll < 68) return 3;
  if (roll < 77) return 4;
  if (roll < 88) return 5;
  if (roll < 93) return 6;
  return 7;
}

function chooseLayer(roll, brushId) {
  if (brushId === 4 && roll < 86) return 2;
  if (roll < 9) return 0;
  if (roll < 55) return 1;
  if (roll < 72) return 3;
  if (roll < 87) return 4;
  return 5;
}

function brushWidth(brushId, styleSeed) {
  return BRUSH_WIDTHS[brushId] * (0.8 + ((styleSeed >>> 16) & 255) / 640);
}

function outsidePaddedHome(x, y, dx, dy, padding) {
  return Math.min(x, x + dx) - padding < -HOME_PADDING
    || Math.min(y, y + dy) - padding < -HOME_PADDING
    || Math.max(x, x + dx) + padding > CHUNK_SIZE + HOME_PADDING
    || Math.max(y, y + dy) + padding > CHUNK_SIZE + HOME_PADDING;
}

function decodeStrokeGeometry(words, cursor, layout, width) {
  const chunkId = words[cursor];
  const packedOrigin = words[cursor + 2];
  const packedDelta = words[cursor + 3];
  const pageIndex = Math.floor(chunkId / CHUNKS_PER_PAGE);
  const pageCell = chunkId % CHUNKS_PER_PAGE;
  const cx = (pageIndex % layout.pageColumns) * PAGE_STRIDE_X + (pageCell % PAGE_CHUNKS_X);
  const cy = Math.floor(pageIndex / layout.pageColumns) * PAGE_STRIDE_Y + Math.floor(pageCell / PAGE_CHUNKS_X);
  const x0 = cx * CHUNK_SIZE + (packedOrigin & 1023);
  const y0 = cy * CHUNK_SIZE + (packedOrigin >>> 10);
  const dx = (packedDelta << 16) >> 16;
  const dy = packedDelta >> 16;
  const padding = Math.ceil(width / 2 + 2);
  return {
    pageIndex,
    cx,
    cy,
    x0,
    y0,
    dx,
    dy,
    paddedBbox: {
      minX: Math.min(x0, x0 + dx) - padding,
      minY: Math.min(y0, y0 + dy) - padding,
      maxX: Math.max(x0, x0 + dx) + padding,
      maxY: Math.max(y0, y0 + dy) + padding,
    },
  };
}

/** Read a stroke's world-space padded bounding box without generating points. */
export function corpusStrokeBounds(words, cursor, layout) {
  const width = brushWidth(words[cursor + 1] & 7, words[cursor + 4]);
  return decodeStrokeGeometry(words, cursor, layout, width).paddedBbox;
}

/** Decode a stroke from the words at `cursor` in a compact batch. */
export function materializeCorpusStroke(index, words, cursor, layout) {
  const traits = words[cursor + 1];
  const seed = words[cursor + 4];
  const brushId = traits & 7;
  const layerId = (traits >>> 3) & 7;
  const pointCount = traits >>> 7;
  const width = brushWidth(brushId, seed);
  const { pageIndex, cx, cy, x0, y0, dx, dy, paddedBbox } = decodeStrokeGeometry(words, cursor, layout, width);
  const random = mulberry32(seed);
  const basePressure = 0.32 + (seed & 255) / 1200;
  const tiltX = ((seed >>> 8) % 57) - 28;
  const tiltY = 16 + ((seed >>> 16) % 27);
  const highlighter = brushId === 4;
  const turns = 2 + (seed % 4);
  const points = new Array(pointCount);
  for (let i = 0; i < pointCount; i += 1) {
    const t = i / (pointCount - 1);
    const noise = random();
    const interior = i !== 0 && i !== pointCount - 1;
    const wobble = interior ? Math.sin(t * turns * 2 * Math.PI) : 0;
    const xProgress = Math.max(0, Math.min(1, t + wobble * (highlighter ? 0.012 : 0.075)));
    const yProgress = Math.max(0, Math.min(1, t + wobble * (highlighter ? 0.05 : 0.33)));
    points[i] = {
      x: x0 + xProgress * dx,
      y: y0 + yProgress * dy,
      pressure: highlighter ? 0.66 + (noise & 31) / 450 : basePressure + 0.32 * Math.sin(t * Math.PI) + (noise & 31) / 350,
      tiltX: tiltX + ((noise >>> 5) & 7) - 3,
      tiltY: tiltY + ((noise >>> 8) & 7) - 3,
    };
  }
  const colors = highlighter ? MARKER_COLORS : INK_COLORS;
  return {
    strokeId: `stroke-${index + 1}`,
    pageIndex,
    cx,
    cy,
    brush: BRUSHES[brushId],
    layer: LAYERS[layerId],
    seed,
    color: colors[seed % colors.length],
    width,
    pointCount,
    points,
    paddedBbox,
    oversized: Boolean(traits & 64),
    createdAt: BASE_EPOCH + index,
  };
}

function* generateBatches({ count, seed, batchSize, mode }, layout) {
  const random = mulberry32(seed);
  for (let firstStrokeIndex = 0; firstStrokeIndex < count; ) {
    const strokeCount = Math.min(batchSize, count - firstStrokeIndex);
    const records = new Uint32Array(strokeCount * WORDS_PER_STROKE);
    const strokes = mode === 'full' ? new Array(strokeCount) : null;
    for (let i = 0, cursor = 0; i < strokeCount; i += 1, cursor += WORDS_PER_STROKE) {
      const index = firstStrokeIndex + i;
      const pageIndex = Math.floor(index / STROKES_PER_PAGE) % layout.pageCount;
      const traits = random();
      const position = random();
      const shape = random();
      const styleSeed = random();
      const longStroke = traits % 20 === 0;
      const brushId = chooseBrush((traits >>> 8) % 100, longStroke);
      const layerId = chooseLayer((traits >>> 16) % 100, brushId);
      const pointCount = longStroke ? 44 + (shape >>> 23) % 48 : MIN_POINTS[brushId] + (shape >>> 24) % POINT_SPAN[brushId];
      const chunkId = pageIndex * CHUNKS_PER_PAGE + (position >>> 20) % CHUNKS_PER_PAGE;
      const x0 = 140 + (position & 1023) % 585;
      const y0 = 120 + ((position >>> 10) & 1023) % 700;
      const vertical = brushId !== 4 && (shape & 7) < 2;
      const length = longStroke ? 1024 + ((shape >>> 3) & 511) : 14 + ((shape >>> 3) & 127) + (brushId === 4 ? 72 : 0);
      const crossAxis = 4 + ((shape >>> 12) & 63);
      const dx = vertical ? crossAxis : length;
      const dy = vertical ? length : (shape & 8 ? crossAxis : -crossAxis);
      const padding = Math.ceil(brushWidth(brushId, styleSeed) / 2 + 2);
      const oversized = outsidePaddedHome(x0, y0, dx, dy, padding);
      records[cursor] = chunkId;
      records[cursor + 1] = (pointCount << 7) | (Number(oversized) << 6) | (layerId << 3) | brushId;
      records[cursor + 2] = (y0 << 10) | x0;
      records[cursor + 3] = (dy << 16) | (dx & 65_535);
      records[cursor + 4] = styleSeed;
      if (strokes) strokes[i] = materializeCorpusStroke(index, records, cursor, layout);
    }
    yield { firstStrokeIndex, strokeCount, records, strokes };
    firstStrokeIndex += strokeCount;
  }
}

/**
 * Full mode yields arrays of stroke descriptors. Summary batches contain five
 * uint32 words per stroke: page-major chunk index, packed
 * brush/layer/oversized/point count, local origin, signed deltas, and style seed.
 */
export function* streamCorpusBatches(options) {
  const resolved = resolveOptions(options);
  const layout = layoutForCount(resolved.count);
  for (const { strokes, ...summary } of generateBatches(resolved, layout)) yield strokes ?? summary;
}

export function estimateCorpusBudget(strokeCount, pointCount, chunkCount) {
  const strokes = integer(strokeCount, 'Stroke count', 0);
  const points = integer(pointCount, 'Point count', 0);
  const chunks = integer(chunkCount, 'Chunk count', 0);
  const metadataBytes = 111 * strokes;
  const mode0 = integer(metadataBytes + 8 * points, 'Mode 0 bytes', 0);
  const mode1 = integer(metadataBytes + 16 * points, 'Mode 1 bytes', 0);
  return { diskBytes: { mode0, mode1 }, chunkHeaderBytes: integer(64 * chunks, 'Chunk header bytes', 0) };
}

function wordBytes(words) {
  if (NATIVE_LITTLE_ENDIAN) return new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  const bytes = new Uint8Array(words.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i], true);
  return bytes;
}

export function generateCorpusReport(options) {
  if (!createHash) throw new Error('Corpus reports require Node.js');
  const resolved = resolveOptions(options);
  const { count: strokeCount, seed } = resolved;
  const layout = layoutForCount(strokeCount);
  const chunkSeen = new Uint8Array(layout.pageCount * CHUNKS_PER_PAGE);
  const brushCounts = new Array(BRUSHES.length).fill(0);
  const layerCounts = new Array(LAYERS.length).fill(0);
  const mixedMediaCounts = Object.fromEntries(MEDIA_TYPES.map((type) => [type, 0]));
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ version: 1, strokeCount, seed, layout, baseEpoch: BASE_EPOCH, brushes: BRUSHES, layers: LAYERS }));
  let pointCount = 0;
  let oversizedCount = 0;
  for (const { records } of generateBatches(resolved, layout)) {
    hash.update(wordBytes(records));
    for (let cursor = 0; cursor < records.length; cursor += WORDS_PER_STROKE) {
      const traits = records[cursor + 1];
      chunkSeen[records[cursor]] = 1;
      brushCounts[traits & 7] += 1;
      layerCounts[(traits >>> 3) & 7] += 1;
      pointCount += traits >>> 7;
      oversizedCount += (traits >>> 6) & 1;
    }
  }
  for (const media of mediaForLayout(layout, seed)) {
    const cellX = media.cx % PAGE_STRIDE_X;
    const cellY = media.cy % PAGE_STRIDE_Y;
    chunkSeen[media.pageIndex * CHUNKS_PER_PAGE + cellY * PAGE_CHUNKS_X + cellX] = 1;
    mixedMediaCounts[media.type] += 1;
    hash.update(JSON.stringify(media));
  }
  // Headers cover the union of stroke and media home chunks.
  const chunkCount = chunkSeen.reduce((sum, seen) => sum + seen, 0);
  return {
    seed,
    baseEpoch: BASE_EPOCH,
    board: { subjects: SUBJECTS, ...layout },
    strokeCount,
    pointCount,
    chunkCount,
    layerHistogram: Object.fromEntries(LAYERS.map((layer, i) => [layer, layerCounts[i]])),
    brushHistogram: Object.fromEntries(BRUSHES.map((brush, i) => [brush, brushCounts[i]])),
    oversizedCount,
    oversizedRatio: oversizedCount / strokeCount,
    mixedMediaCounts,
    ...estimateCorpusBudget(strokeCount, pointCount, chunkCount),
    digest: hash.digest('hex'),
  };
}

export const CORPUS_HELP = `Usage: node scripts/perf/phase0/corpus-generator.mjs [options]

  --preset 18.5k|100k|1m|10m    Corpus preset (default: 18.5k)
  --count N                    Custom positive integer stroke count
  --seed S                     Integer PRNG seed (default: 42)
  --mode summary|full          Compact streaming or materialize points per batch (default: summary)
  --out FILE                   Write the JSON report to FILE
  --help                       Show this help
`;

if (isNode && process.argv[1]) {
  const { pathToFileURL } = await import('node:url');
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { parseArgs, writeJson } = await import('../common.mjs');
    try {
      const args = parseArgs(process.argv.slice(2));
      if (args.help) {
        process.stdout.write(CORPUS_HELP);
      } else {
        const report = generateCorpusReport(args);
        if (args.out !== undefined) {
          if (typeof args.out !== 'string' || !args.out.trim()) throw new Error('--out requires a file path');
          writeJson(args.out, report);
        }
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      }
    } catch (error) {
      process.stderr.write(`${error.message}\n${CORPUS_HELP}`);
      process.exitCode = 1;
    }
  }
}
