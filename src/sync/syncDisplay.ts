import { createContext, useContext } from 'react';
import { createStore, useStore } from 'zustand';
import type { SyncProgressState } from './syncProgress';

export interface ManualSyncResult {
  repairedBlobs?: number;
  pendingChanges?: number;
}

export type ManualSyncHandler = () => void | string | ManualSyncResult | Promise<void | string | ManualSyncResult>;

interface SyncDisplay {
  status?: string;
  progress?: SyncProgressState;
  diagnostic?: string[];
  pending: number;
}

export const SyncDisplayContext = createContext(createStore<SyncDisplay>(() => ({ pending: 0 })));

export function createSyncDisplay() {
  const store = createStore<SyncDisplay>(() => ({ status: '尚未同步', pending: 0 }));
  return {
    store,
    setSyncStatus(status: string) {
      if (status !== store.getState().status) store.setState({ status });
    },
    setSyncProgress(progress?: SyncProgressState) {
      if (progress !== store.getState().progress) store.setState({ progress });
    },
    setSyncDiagnostic: (diagnostic: string[]) => store.setState({ diagnostic }),
    setPendingCount(pending: number) {
      if (pending !== store.getState().pending) store.setState({ pending });
    },
    tick(elapsedSeconds: number) {
      const { progress, status } = store.getState();
      if (!status?.startsWith('正在同步') || !progress || progress.elapsedSeconds === elapsedSeconds) return;
      store.setState({ progress: { ...progress, elapsedSeconds } });
    },
  };
}

export function useSyncDisplay() {
  const { status, progress, diagnostic, pending } = useStore(useContext(SyncDisplayContext));
  const waiting = pending > 0 && !progress?.conflictBlocked && (!progress || ['done', 'pending', 'idle'].includes(progress.stage));
  return { status: waiting ? `${pending} 条更改待上传` : status, progress: waiting ? undefined : progress, diagnostic };
}
