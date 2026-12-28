import { create } from 'zustand';
import { formatSkippedDropWarning, type RejectedDropFile } from '../utils/importFileClassifier';

export type ImportActivityStage = '读取中' | '解压中' | '校验中' | '转换中' | '保存中';

export type ImportActivityState =
  | {
    kind: 'progress';
    label: string;
    stage?: ImportActivityStage;
    percent?: number;
    current?: number;
    total?: number;
    icon?: 'pptx' | 'default';
  }
  | {
    kind: 'done';
    message: string;
    details?: string;
  }
  | {
    kind: 'error';
    message: string;
    details?: string;
  };

export interface ImportWarningState {
  message: string;
  details?: string;
}

interface ImportActivityStore {
  activity: ImportActivityState | null;
  warning: ImportWarningState | null;
  setProgress(progress: Omit<Extract<ImportActivityState, { kind: 'progress' }>, 'kind'>): void;
  setDone(message: string, details?: string): void;
  setError(message: string, details?: string): void;
  clearActivity(): void;
  setWarning(warning: ImportWarningState | null): void;
  reportSkippedDrop(rejected: readonly RejectedDropFile[], acceptedFormatsLabel: string): void;
  dismissWarning(): void;
  dismissActivity(): void;
  reset(): void;
}

export const useImportActivityStore = create<ImportActivityStore>((set) => ({
  activity: null,
  warning: null,
  setProgress: (progress) => set({ activity: { kind: 'progress', ...progress } }),
  setDone: (message, details) => set({ activity: { kind: 'done', message, details } }),
  setError: (message, details) => set({ activity: { kind: 'error', message, details } }),
  clearActivity: () => set((state) => (state.activity?.kind === 'progress' ? { activity: null } : state)),
  setWarning: (warning) => set({ warning }),
  reportSkippedDrop: (rejected, acceptedFormatsLabel) => {
    if (!rejected.length) return;
    set({ warning: formatSkippedDropWarning(rejected, acceptedFormatsLabel) });
  },
  dismissWarning: () => set({ warning: null }),
  dismissActivity: () => set({ activity: null }),
  reset: () => set({ activity: null, warning: null }),
}));
