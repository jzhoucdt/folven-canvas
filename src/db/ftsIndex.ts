import { getChunkStoreEngineForTarget } from '../boardStore/chunkClientBridge';
import type { ChunkFtsTermKey } from '../boardStore/chunkFtsIndex';
import { isChunkedBoardEngineEnabled } from '../boardStore/featureFlags';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, InkTranscription, MarkdownNote, Stroke } from '../types/ink';
import { inkDb, type InkOSDB } from './inkDb';
import { hashStrokeIds } from '../engine/transcriptionFingerprint';

export interface FtsEntry {
  id: string;
  docId: string;
  targetId: CanvasTargetId;
  source: 'pdf-text' | 'markdown' | 'handwriting';
  clusterId?: string;
  bbox?: BBox;
  text: string;
  latex?: string;
  updatedAt: number;
  transcriptionSource?: InkTranscription['source'];
}

export type IndexedFtsEntry = FtsEntry & { terms: string[] };

export function isSearchableFtsQuery(query: string): boolean {
  const trimmed = query.trim();
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmed) || [...trimmed].length >= 2;
}

function normalize(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
}

function tokens(text: string): string[] {
  return [...new Set(normalize(text).match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu) ?? [])];
}

export function indexFtsEntry(entry: FtsEntry): IndexedFtsEntry {
  return { ...entry, terms: tokens(`${entry.text}\n${entry.latex ?? ''}`) };
}

export function shouldReplaceFtsEntry(next: FtsEntry, previous?: FtsEntry): boolean {
  if (!previous) return true;
  if (next.source === 'handwriting' && previous.source === 'handwriting' &&
    next.transcriptionSource !== previous.transcriptionSource) {
    return next.transcriptionSource === 'cloud-vlm';
  }
  return next.updatedAt >= previous.updatedAt;
}

export async function indexFtsEntries(entries: FtsEntry[], db = inkDb): Promise<void> {
  if (!entries.length) return;
  await db.transaction('rw', db.ftsEntries, async () => {
    const previous = await db.ftsEntries.bulkGet(entries.map(({ id }) => id));
    await db.ftsEntries.bulkPut(entries.filter((entry, index) => shouldReplaceFtsEntry(entry, previous[index])).map(indexFtsEntry));
  });
}

export async function replaceTargetFts(
  targetId: CanvasTargetId, source: FtsEntry['source'], entries: FtsEntry[], db = inkDb, shouldContinue?: () => boolean,
): Promise<void> {
  await db.transaction('rw', db.ftsEntries, async () => {
    if (shouldContinue?.() === false) return;
    const previousIds = await db.ftsEntries.where('[targetId+source]').equals([targetId, source]).primaryKeys();
    if (shouldContinue?.() === false) return;
    const previous = await db.ftsEntries.bulkGet(previousIds);
    if (shouldContinue?.() === false) return;
    const byId = new Map(previous.filter((entry): entry is IndexedFtsEntry => Boolean(entry)).map((entry) => [entry.id, entry]));
    const currentIds = new Set(entries.map(({ id }) => id));
    const removed = previousIds.filter((id) => !currentIds.has(String(id)));
    const changed = entries.flatMap((entry) => {
      const old = byId.get(entry.id);
      if (!shouldReplaceFtsEntry(entry, old)) return [];
      const indexed = indexFtsEntry(entry);
      return !old || JSON.stringify(indexed) !== JSON.stringify(old) ? [indexed] : [];
    });
    await Promise.all([db.ftsEntries.bulkDelete(removed), db.ftsEntries.bulkPut(changed)]);
  });
}

export function markdownFtsEntry(note: MarkdownNote): FtsEntry {
  const { id, targetId, content, x, y, width, height, rotation = 0, skew = 0, updatedAt } = note;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([dx, dy]) => {
    const along = dx + dy * Math.tan(skew);
    return { x: x + along * cos - dy * sin, y: y + along * sin + dy * cos };
  });
  const latex = [...content.matchAll(/\$\$([\s\S]+?)\$\$|\$([^$\n]+)\$/g)].map((match) => match[1] ?? match[2]).join('\n');
  return { id: `markdown:${id}`, docId: documentIdForTarget(targetId), targetId, source: 'markdown', text: content, latex,
    bbox: { minX: Math.min(...corners.map((p) => p.x)), minY: Math.min(...corners.map((p) => p.y)),
      maxX: Math.max(...corners.map((p) => p.x)), maxY: Math.max(...corners.map((p) => p.y)) }, updatedAt };
}

export function transcriptionFtsEntry(targetId: CanvasTargetId, transcription: InkTranscription): FtsEntry {
  const { clusterId, bbox, text, latex, updatedAt, source } = transcription;
  return { id: `handwriting:${JSON.stringify([targetId, clusterId])}`, docId: documentIdForTarget(targetId), targetId,
    source: 'handwriting', clusterId, bbox, text, latex: latex ?? undefined, updatedAt, transcriptionSource: source };
}

export function handwritingFtsEntries(targetId: CanvasTargetId, strokes: readonly Stroke[]): FtsEntry[] {
  const byId = new Map(strokes.map((stroke) => [stroke.id, stroke]));
  const clusterIds = new Map<string, string[]>();
  for (const stroke of strokes) {
    if (!stroke.cluster_id) continue;
    const ids = clusterIds.get(stroke.cluster_id);
    if (ids) ids.push(stroke.id);
    else clusterIds.set(stroke.cluster_id, [stroke.id]);
  }
  const fingerprints = new Map<string, { count: number; hash: string }>();
  const fingerprint = (clusterId: string) => {
    const cached = fingerprints.get(clusterId);
    if (cached) return cached;
    const ids = clusterIds.get(clusterId) ?? [];
    const value = { count: ids.length, hash: hashStrokeIds(ids) };
    fingerprints.set(clusterId, value);
    return value;
  };
  const entries = new Map<string, FtsEntry>();
  for (const { transcription, cluster_id } of strokes) {
    if (!transcription || cluster_id !== transcription.clusterId ||
      !(transcription.text?.trim() || transcription.latex?.trim())) continue;
    if (typeof transcription.strokeCount === 'number' && typeof transcription.strokeHash === 'string') {
      const current = fingerprint(cluster_id);
      if (current.count !== transcription.strokeCount || current.hash !== transcription.strokeHash) continue;
    } else if (Array.isArray(transcription.strokeIds) && transcription.strokeIds.some((id) => byId.get(id)?.cluster_id !== cluster_id)) {
      continue;
    }
    const entry = transcriptionFtsEntry(targetId, transcription);
    if (shouldReplaceFtsEntry(entry, entries.get(entry.id))) entries.set(entry.id, entry);
  }
  return [...entries.values()];
}

async function resolveCluster(db: InkOSDB, targetId: CanvasTargetId, clusterId: string): Promise<IndexedFtsEntry | undefined> {
  const records = await db.chunkFts.where('[targetId+clusterId]').equals([targetId, clusterId]).toArray();
  const ids = new Set<string>();
  for (const row of records) {
    if (row.kind === 'membership') for (const id of row.strokeIds) ids.add(id);
  }
  let hash: string | undefined;
  let best: IndexedFtsEntry | undefined;
  for (const row of records) {
    if (row.kind !== 'posting' || !shouldReplaceFtsEntry(row.entry, best)) continue;
    const { strokeCount, strokeHash, strokeIds } = row.fingerprint;
    if (typeof strokeCount === 'number' && typeof strokeHash === 'string') {
      if (strokeCount !== ids.size) continue;
      hash ??= hashStrokeIds([...ids]);
      if (strokeHash !== hash) continue;
    } else if (strokeIds?.some((id) => !ids.has(id))) continue;
    best = row.entry;
  }
  return best;
}

/** Follow term postings and validate only the candidate clusters against persisted membership. */
async function visitChunkFtsMatches(db: InkOSDB, prefix: string, docIds: ReadonlySet<string> | undefined,
  visit: (entry: IndexedFtsEntry) => void): Promise<void> {
  const cache = new Map<string, IndexedFtsEntry | undefined>();
  const pageSize = 128;
  let lower: [string] | ChunkFtsTermKey = [prefix];
  const upper = [`${prefix}\uffff`];
  await db.transaction('r', [db.chunkFts, db.chunkFtsTerms], async () => {
    while (true) {
      const page = await db.chunkFtsTerms.where('[term+targetId+chunkKey+entryKey]')
        .between(lower, upper, false, false).limit(pageSize).toArray();
      for (const { targetId, docId, clusterId } of page) {
        if (docIds && !docIds.has(docId)) continue;
        const key = JSON.stringify([targetId, clusterId]);
        if (cache.has(key)) continue;
        if (cache.size >= pageSize) cache.delete(cache.keys().next().value!);
        const winner = await resolveCluster(db, targetId, clusterId);
        cache.set(key, winner);
        if (winner) visit(winner);
      }
      if (page.length < pageSize) break;
      const { term, targetId, chunkKey, entryKey } = page[page.length - 1];
      lower = [term, targetId, chunkKey, entryKey];
    }
  });
}

export async function searchFts(query: string, { db = inkDb, docIds, limit = 40, visible }: {
  db?: InkOSDB; docIds?: ReadonlySet<string>; limit?: number; visible?(entry: FtsEntry): boolean;
} = {}): Promise<FtsEntry[]> {
  const terms = tokens(query).sort((a, b) => b.length - a.length);
  if (!terms.length || limit <= 0) return [];
  const phrase = normalize(query.trim());
  const score = (entry: IndexedFtsEntry) => Number(normalize(`${entry.text} ${entry.latex ?? ''}`).includes(phrase));
  const top: Array<{ entry: IndexedFtsEntry; order: number }> = [];
  let order = 0;
  const compare = (a: { entry: IndexedFtsEntry; order: number }, b: { entry: IndexedFtsEntry; order: number }) =>
    score(b.entry) - score(a.entry) || b.entry.updatedAt - a.entry.updatedAt || a.order - b.order;
  const consider = (row: IndexedFtsEntry) => {
    const currentOrder = order++;
    if ((!docIds || docIds.has(row.docId)) && (!visible || visible(row)) && terms.every((term) => row.terms.some((word) => word.startsWith(term)))) {
      if (top.some(({ entry }) => entry.id === row.id)) return;
      top.push({ entry: row, order: currentOrder });
      top.sort(compare);
      if (top.length > limit) top.pop();
    }
  };
  const chunked = isChunkedBoardEngineEnabled();
  const chunkTargets = chunked ? new Set((await db.chunkFts.where('kind').equals('target').primaryKeys()).map(([targetId]) => targetId)) : undefined;
  await db.ftsEntries.where('terms').startsWith(terms[0]).distinct().each((row) => {
    if (row.source === 'handwriting' && chunkTargets && (chunkTargets.has(row.targetId) || getChunkStoreEngineForTarget(row.targetId))) return;
    consider(row);
  });
  if (chunked) await visitChunkFtsMatches(db, terms[0], docIds, consider);
  return top.map(({ entry: { terms: _terms, ...entry } }) => entry);
}
