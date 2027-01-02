let chunkedBoardEngineOverride: boolean | undefined;
const chunkEngineListeners = new Set<() => void>();

/** Phase 1A keeps the chunk engine opt-in until migration has been verified. */
export function isChunkedBoardEngineEnabled(): boolean {
  return chunkedBoardEngineOverride ?? false;
}

/** Tests and development tooling can explicitly toggle the opt-in engine. */
export function setChunkedBoardEngineEnabledForTests(enabled: boolean | undefined): void {
  const before = isChunkedBoardEngineEnabled();
  chunkedBoardEngineOverride = enabled;
  if (before !== isChunkedBoardEngineEnabled()) {
    for (const listener of chunkEngineListeners) listener();
  }
}

export function subscribeChunkedBoardEngineEnabled(listener: () => void): () => void {
  chunkEngineListeners.add(listener);
  return () => { chunkEngineListeners.delete(listener); };
}
