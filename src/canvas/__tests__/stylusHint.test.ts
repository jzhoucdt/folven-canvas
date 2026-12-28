import { beforeEach, describe, expect, it } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import { canShowStylusHint, coolDownStylusHint, permanentlyDismissStylusHint, readStylusHintPreference,
  shouldOfferWindowsInkHint, STYLUS_ALLOW_HINT_STORAGE_KEY, STYLUS_HINT_COOLDOWN_MS, STYLUS_HINT_STORAGE_KEY,
  resetPenInputSeen, StylusHintTracker, stylusStatusLabel } from '../stylusHint';

describe('Windows Ink hint', () => {
  let storage: Map<string, string>;
  const store = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  beforeEach(() => { storage = new Map(); resetPenInputSeen(); });

  it('shows the Windows Ink hint on the fifth mouse stroke only for detected Windows tablets', () => {
    const tracker = new StylusHintTracker();
    const results = Array.from({ length: 5 }, () => tracker.observedStroke('mouse', true));
    expect(results.slice(0, 4)).toEqual([null, null, null, null]);
    expect(results[4]).toBe('ink-hint');
    expect(tracker.penSeen).toBe(false);
    expect(stylusStatusLabel('windows', false, true, false)).toBe('检测到数位板但未收到 Windows Ink 信号');
    expect(stylusStatusLabel('windows', false, false, false)).toBe('未检测到外接数位板');
    expect(shouldOfferWindowsInkHint('windows', true, false, false)).toBe(true);
    expect(shouldOfferWindowsInkHint('windows', false, false, false)).toBe(false);
    expect(shouldOfferWindowsInkHint('linux', true, true, false)).toBe(false);
    expect(stylusStatusLabel('linux', true, true, true)).toBe('未检测到外接数位板');
    expect(stylusStatusLabel('windows', true, true, true)).toBe('已接入 Windows Ink');
  });

  it('keeps mouse-only systems free of a tablet warning and clears the warning on pen input', () => {
    const tracker = new StylusHintTracker();
    Array.from({ length: 5 }, () => tracker.observedStroke('mouse', true));
    expect(stylusStatusLabel('windows', tracker.penSeen, false, false)).toBe('未检测到外接数位板');
    expect(tracker.observedStroke('pen', true)).toBeNull();
    expect(tracker.penSeen).toBe(true);
    expect(stylusStatusLabel('windows', tracker.penSeen, true, false)).toBe('已接入 Windows Ink');
    expect(tracker.observedStroke('mouse', true)).toBeNull();
  });

  it('persists permanent dismissal independently for each hint', () => {
    permanentlyDismissStylusHint(store, STYLUS_HINT_STORAGE_KEY);
    expect(readStylusHintPreference(store).permanentlyDismissed).toBe(true);
    expect(canShowStylusHint(readStylusHintPreference(store))).toBe(false);
    permanentlyDismissStylusHint(store, STYLUS_ALLOW_HINT_STORAGE_KEY);
    expect(readStylusHintPreference(store, STYLUS_ALLOW_HINT_STORAGE_KEY).permanentlyDismissed).toBe(true);
  });

  it('applies a 14-day cooldown and permanently silences after two dismissals', () => {
    const now = 100_000;
    coolDownStylusHint(now, store);
    const first = readStylusHintPreference(store);
    expect(first.dismissedUntil).toBe(now + STYLUS_HINT_COOLDOWN_MS);
    expect(canShowStylusHint(first, now + STYLUS_HINT_COOLDOWN_MS - 1)).toBe(false);
    expect(canShowStylusHint(first, now + STYLUS_HINT_COOLDOWN_MS)).toBe(true);
    coolDownStylusHint(now + STYLUS_HINT_COOLDOWN_MS, store);
    expect(readStylusHintPreference(store)).toMatchObject({ permanentlyDismissed: true, cooldownDismissals: 2 });
  });

  it('prompts after three consecutive blocked mouse drawing attempts and enables mouse drawing through the setting', () => {
    const tracker = new StylusHintTracker();
    expect(tracker.blockedMouseAttempt()).toBeNull();
    expect(tracker.blockedMouseAttempt()).toBeNull();
    expect(tracker.blockedMouseAttempt()).toBe('allow-hint');
    useInkStore.getState().setStylusSettings({ allowMouseAndTouchDraw: false });
    expect(useInkStore.getState().stylusSettings.allowMouseAndTouchDraw).toBe(false);
    useInkStore.getState().setStylusSettings({ allowMouseAndTouchDraw: true });
    expect(useInkStore.getState().stylusSettings.allowMouseAndTouchDraw).toBe(true);
  });
});
