import { useSyncExternalStore } from 'react';
import type { CanvasTargetId } from '../types/ink';

export interface WorkspaceOcrProgress {
  active: boolean;
  completed: number;
  total: number;
  targetId: CanvasTargetId | null;
}

const IDLE_PROGRESS: WorkspaceOcrProgress = {
  active: false,
  completed: 0,
  total: 0,
  targetId: null,
};
let progress: WorkspaceOcrProgress = IDLE_PROGRESS;
const listeners = new Set<() => void>();

export function getWorkspaceOcrProgress(): WorkspaceOcrProgress {
  return progress;
}

export function subscribeWorkspaceOcrProgress(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setWorkspaceOcrProgress(next: WorkspaceOcrProgress): void {
  if (progress.active === next.active && progress.completed === next.completed
    && progress.total === next.total && progress.targetId === next.targetId) return;
  progress = next;
  listeners.forEach((listener) => {
    listener();
  });
}

export function resetWorkspaceOcrProgress(): void {
  if (progress === IDLE_PROGRESS) return;
  progress = IDLE_PROGRESS;
  listeners.forEach((listener) => {
    listener();
  });
}

export const resetWorkspaceOcrProgressForTest = resetWorkspaceOcrProgress;

export function useWorkspaceOcrProgress(): WorkspaceOcrProgress {
  return useSyncExternalStore(subscribeWorkspaceOcrProgress, getWorkspaceOcrProgress, getWorkspaceOcrProgress);
}
