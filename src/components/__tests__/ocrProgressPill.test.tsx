// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OcrProgressPill } from '../OcrProgressPill';
import { resetWorkspaceOcrProgress, setWorkspaceOcrProgress } from '../../engine/ocrProgress';
import { useInkStore } from '../../store/useInkStore';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ocrProvider: 'rapidocr' } });
  document.documentElement.lang = 'zh-CN';
});

afterEach(() => {
  cleanup();
  resetWorkspaceOcrProgress();
  vi.unstubAllGlobals();
});

it('renders only for an active multi-cluster OCR run and follows locale copy', async () => {
  render(<OcrProgressPill />);
  expect(screen.queryByRole('status')).toBeNull();

  act(() => setWorkspaceOcrProgress({ active: true, completed: 1, total: 1, targetId: 'board:test' }));
  expect(screen.queryByRole('status')).toBeNull();

  act(() => setWorkspaceOcrProgress({ active: true, completed: 2, total: 3, targetId: 'board:test' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('正在识别笔迹 2/3'));

  document.documentElement.lang = 'en-US';
  act(() => setWorkspaceOcrProgress({ active: true, completed: 2, total: 4, targetId: 'board:test' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Indexing notes 2/4'));

  act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ocrProvider: 'disabled' } }));
  expect(screen.queryByRole('status')).toBeNull();
});
