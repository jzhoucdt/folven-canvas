import { afterEach, expect, it, vi } from 'vitest';
import { isInteractionActive, markCameraActivity, waitForInteractionIdle } from '../interactionActivity';
import { createSlowInteractionDetector } from '../slowInteraction';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../writingFreeze';

afterEach(() => {
  resetWritingFreezeForTest();
  vi.useRealTimers();
});

it('requires four consecutive seconds of slow interaction frames', () => {
  const show = vi.fn();
  const sample = createSlowInteractionDetector(show, () => true);
  for (let start = 0; start < 3_900; start += 50) sample('pan', start, start + 50);
  sample('pan', 5_000, 5_100);
  sample('write', 5_100, 5_150);
  expect(show).not.toHaveBeenCalled();
  for (let start = 5_150; start < 9_100; start += 50) sample('write', start, start + 50);
  expect(show).toHaveBeenCalledOnce();
});

it('clears the streak on fast frames and when the prompt is ineligible', () => {
  const show = vi.fn();
  let eligible = true;
  const sample = createSlowInteractionDetector(show, () => eligible);
  for (let start = 0; start < 3_800; start += 50) sample('pan', start, start + 50);
  sample('pan', 3_830, 3_845);
  for (let start = 3_880; start < 4_880; start += 50) sample('pan', start, start + 50);
  eligible = false;
  for (let start = 4_880; start < 8_980; start += 50) sample('pan', start, start + 50);
  expect(show).not.toHaveBeenCalled();
});

it('does not treat sparse input that renders promptly as slow frames', () => {
  const show = vi.fn();
  const sample = createSlowInteractionDetector(show, () => true);
  for (let start = 0; start < 6_000; start += 90) sample('pan', start, start + 10);
  expect(show).not.toHaveBeenCalled();
});

it('waits for both camera activity and writing cooldown before resuming maintenance', async () => {
  vi.useFakeTimers();
  enterWritingFreeze();
  markCameraActivity();
  const resume = vi.fn();
  void waitForInteractionIdle().then(resume);
  exitWritingFreeze();
  await vi.advanceTimersByTimeAsync(400);
  markCameraActivity();
  await vi.advanceTimersByTimeAsync(249);
  expect(isInteractionActive()).toBe(true);
  expect(resume).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(isInteractionActive()).toBe(false);
  expect(resume).toHaveBeenCalledOnce();
});
