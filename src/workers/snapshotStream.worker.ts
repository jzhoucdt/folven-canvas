/// <reference lib="webworker" />

import '../polyfills';
import { performSnapshotStreamRequest, type SnapshotStreamRequest } from './snapshotStream';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async ({ data }: MessageEvent<{ id: number; request: SnapshotStreamRequest }>) => {
  const { id, request } = data;
  try {
    const response = await performSnapshotStreamRequest(request);
    scope.postMessage({ id, response });
  } catch (error) {
    scope.postMessage({
      id,
      response: {
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
};
