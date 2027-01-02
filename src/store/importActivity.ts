import { create } from 'zustand';
import { accountSessionGeneration } from '../db/accountSessionGuard';
import { formatSkippedDropWarning, type RejectedDropFile } from '../utils/importFileClassifier';

export type ImportStage = 'reading' | 'unpacking' | 'verifying' | 'converting' | 'saving';

interface ImportProgress {
  label: string;
  stage: ImportStage;
  percent?: number;
}

interface ImportNotice {
  message: string;
  details?: string;
}

export type ImportResult = ImportNotice & { kind: 'done' | 'error' };

export const useImportActivityStore = create<{
  pending: ReadonlyMap<symbol, ImportProgress>;
  result: ImportResult | null;
  warning: ImportNotice | null;
  dismissResult(): void;
  dismissWarning(): void;
}>(() => ({
  pending: new Map(),
  result: null,
  warning: null,
  dismissResult: () => useImportActivityStore.setState({ result: null }),
  dismissWarning: () => useImportActivityStore.setState({ warning: null }),
}));

export function reportSkippedImport(rejected: readonly RejectedDropFile[], acceptedFormatsLabel: string) {
  if (rejected.length) useImportActivityStore.setState({ warning: formatSkippedDropWarning(rejected, acceptedFormatsLabel) });
}

export function reportImportResult(result: ImportResult) {
  useImportActivityStore.setState({ result });
}

export function resetImportActivity() {
  useImportActivityStore.setState({ pending: new Map(), result: null, warning: null });
}

export function beginImportActivity(initial: ImportProgress) {
  const id = Symbol();
  const generation = accountSessionGeneration();
  const store = useImportActivityStore;
  store.setState(({ pending, result }) => ({
    pending: new Map(pending).set(id, initial),
    result: pending.size ? result : null,
  }));

  return {
    update(progress: Partial<ImportProgress>) {
      store.setState((state) => {
        const current = state.pending.get(id);
        if (!current || generation !== accountSessionGeneration()) return state;
        return { pending: new Map(state.pending).set(id, { ...current, ...progress }) };
      });
    },
    finish(result?: ImportResult) {
      store.setState((state) => {
        if (!state.pending.has(id)) return state;
        const pending = new Map(state.pending);
        pending.delete(id);
        if (!result || generation !== accountSessionGeneration() || (result.kind === 'done' && state.result?.kind === 'error')) return { pending };
        return { pending, result };
      });
    },
  };
}
