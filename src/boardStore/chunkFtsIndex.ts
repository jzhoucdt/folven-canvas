import { type IndexedFtsEntry, indexFtsEntry, transcriptionFtsEntry } from '../db/ftsIndex';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, InkTranscription, Stroke } from '../types/ink';
import type { ClientChunkStoreEngine } from './chunkClientBridge';

type ChunkFtsKey = [targetId: CanvasTargetId, chunkKey: string, entryKey: string];
export type ChunkFtsTermKey = [term: string, ...key: ChunkFtsKey];

interface ChunkFtsRow {
  targetId: CanvasTargetId;
  chunkKey: string;
  entryKey: string;
  docId: string;
}

export type ChunkFtsRecord = ChunkFtsRow & (
  | { kind: 'target' }
  | { kind: 'chunk'; contentHash: string }
  | { kind: 'membership'; clusterId: string; strokeIds: string[] }
  | { kind: 'posting'; clusterId: string; entry: IndexedFtsEntry; fingerprint: Pick<InkTranscription, 'strokeCount' | 'strokeHash' | 'strokeIds'> }
);

export type ChunkFtsTerm = ChunkFtsRow & { term: string; clusterId: string };

function buildPostings(targetId: CanvasTargetId, chunkKey: string, contentHash: string, strokes: readonly Stroke[]) {
  const docId = documentIdForTarget(targetId);
  const scope = { targetId, chunkKey, docId };
  const records: ChunkFtsRecord[] = [{ ...scope, entryKey: '', kind: 'chunk', contentHash }];
  const terms: ChunkFtsTerm[] = [];
  const memberIds = new Map<string, string[]>();
  const transcriptions = new Map<string, Set<string>>();
  for (const { id, cluster_id: clusterId, transcription } of strokes) {
    if (!clusterId) continue;
    const ids = memberIds.get(clusterId);
    if (ids) ids.push(id);
    else memberIds.set(clusterId, [id]);
    if (!transcription || transcription.clusterId !== clusterId ||
      !(transcription.text?.trim() || transcription.latex?.trim())) continue;
    const prior = transcriptions.get(clusterId) ?? new Set<string>();
    const signature = JSON.stringify(transcription);
    if (prior.has(signature)) continue;
    prior.add(signature);
    transcriptions.set(clusterId, prior);
    const entry = indexFtsEntry(transcriptionFtsEntry(targetId, transcription));
    const entryKey = `posting:${records.length}`;
    const { strokeCount, strokeHash, strokeIds } = transcription;
    records.push({ ...scope, entryKey, kind: 'posting', clusterId, entry, fingerprint: { strokeCount, strokeHash, strokeIds } });
    for (const term of entry.terms) terms.push({ ...scope, entryKey, term, clusterId });
  }
  for (const [clusterId, strokeIds] of memberIds) {
    records.push({ ...scope, entryKey: `membership:${clusterId}`, kind: 'membership', clusterId, strokeIds });
  }
  return { records, terms };
}

/** Bootstrap from chunk metadata or reconcile the keys emitted by a single or coalesced commit. */
export async function synchronizeChunkFts(engine: ClientChunkStoreEngine, {
  db = inkDb, keys, shouldContinue = () => true,
}: { db?: InkOSDB; keys?: Iterable<string>; shouldContinue?: () => boolean } = {}): Promise<boolean> {
  const { targetId, headers } = engine;
  const targetKey: ChunkFtsKey = [targetId, '', ''];
  const target = await db.chunkFts.get(targetKey);
  if (!target && shouldContinue()) {
    await db.chunkFts.put({ targetId, chunkKey: '', entryKey: '', docId: documentIdForTarget(targetId), kind: 'target' });
  }
  const indexed = keys && target ? undefined : await db.chunkFts.where('[targetId+kind]').equals([targetId, 'chunk']).toArray();
  const previousByKey = indexed && new Map(indexed.map((row) => [row.chunkKey, row]));
  const selected = previousByKey ? new Set([...headers.keys(), ...previousByKey.keys()]) : keys ?? [];
  for (const chunkKey of selected) {
    if (!shouldContinue()) return false;
    const previous = previousByKey ? previousByKey.get(chunkKey) : await db.chunkFts.get([targetId, chunkKey, '']);
    const header = headers.get(chunkKey);
    if (header?.liveCount && previous?.kind === 'chunk' && previous.contentHash === header.liveContentHash) continue;
    if (!header?.liveCount && !previous) continue;
    let postings: ReturnType<typeof buildPostings> | undefined;
    let contentHash: string | undefined;
    if (header?.liveCount) {
      for await (const batch of engine.iterateChunkBatches({ keys: [chunkKey], evict: true })) {
        contentHash = batch.contentHash;
        postings = buildPostings(targetId, chunkKey, contentHash, batch.strokes);
      }
    }
    const isCurrent = () => {
      const current = headers.get(chunkKey);
      return shouldContinue() && contentHash === (current?.liveCount ? current.liveContentHash : undefined);
    };
    const updated = await db.transaction('rw', [db.chunkFts, db.chunkFtsTerms], async () => {
      if (!isCurrent()) return false;
      const scope = [targetId, chunkKey];
      await Promise.all([
        db.chunkFts.where('[targetId+chunkKey]').equals(scope).delete(),
        db.chunkFtsTerms.where('[targetId+chunkKey]').equals(scope).delete(),
      ]);
      if (postings) await Promise.all([db.chunkFts.bulkPut(postings.records), db.chunkFtsTerms.bulkPut(postings.terms)]);
      return true;
    });
    if (!updated) return false;
  }
  return shouldContinue();
}
