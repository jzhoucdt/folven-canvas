let chunkedBoardEngineOverride: boolean | undefined;

/** Phase 1A keeps the chunk engine opt-in until migration has been verified. */
export function isChunkedBoardEngineEnabled(): boolean {
  return chunkedBoardEngineOverride ?? false;
}

/** Tests and development tooling can explicitly toggle the opt-in engine. */
export function setChunkedBoardEngineEnabledForTests(enabled: boolean | undefined): void {
  chunkedBoardEngineOverride = enabled;
}
