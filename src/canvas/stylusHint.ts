export const WINDOWS_INK_HINT = '检测到数位板未开启 Windows Ink，压感、笔侧键与笔尖缩放等部分功能无法正常使用。建议在数位板驱动中勾选开启 Windows Ink。';
export const STYLUS_HINT_STORAGE_KEY = 'folven.stylus-hint';
export const STYLUS_ALLOW_HINT_STORAGE_KEY = 'folven.stylus-allow-hint';
export const STYLUS_HINT_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;

export interface StylusHintPreference {
  permanentlyDismissed: boolean;
  cooldownDismissals: number;
  dismissedUntil: number;
}

const unavailableStorage = {
  getItem: () => null,
  setItem: () => undefined,
};

export function stylusHintStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  return typeof localStorage === 'undefined' ? unavailableStorage : localStorage;
}

export type StylusStatusLabel = '已接入 Windows Ink' | '检测到数位板但未收到 Windows Ink 信号' | '未检测到外接数位板';

let penInputSeen = false;
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'pen') penInputSeen = true;
  }, true);
}

export function hasPenInputBeenSeen(): boolean {
  return penInputSeen;
}

export function resetPenInputSeen(): void {
  penInputSeen = false;
}

export function stylusStatusLabel(platform: string, penSeen: boolean, tabletHardwareDetected: boolean, wintabInstalled: boolean): StylusStatusLabel {
  if (platform === 'windows' && penSeen) return '已接入 Windows Ink';
  if (platform === 'windows' && (tabletHardwareDetected || wintabInstalled)) return '检测到数位板但未收到 Windows Ink 信号';
  return '未检测到外接数位板';
}

export function shouldOfferWindowsInkHint(platform: string, tabletHardwareDetected: boolean, wintabInstalled: boolean, penSeen: boolean): boolean {
  return platform === 'windows' && (tabletHardwareDetected || wintabInstalled) && !penSeen;
}

export function readStylusHintPreference(storage: Pick<Storage, 'getItem'>, key = STYLUS_HINT_STORAGE_KEY): StylusHintPreference {
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? '{}') as Partial<StylusHintPreference>;
    return {
      permanentlyDismissed: parsed.permanentlyDismissed === true,
      cooldownDismissals: Number.isFinite(parsed.cooldownDismissals) ? Math.max(0, parsed.cooldownDismissals!) : 0,
      dismissedUntil: Number.isFinite(parsed.dismissedUntil) ? Math.max(0, parsed.dismissedUntil!) : 0,
    };
  } catch {
    return { permanentlyDismissed: false, cooldownDismissals: 0, dismissedUntil: 0 };
  }
}

export function canShowStylusHint(preference: StylusHintPreference, now = Date.now()): boolean {
  return !preference.permanentlyDismissed && preference.dismissedUntil <= now;
}

export function permanentlyDismissStylusHint(storage: Pick<Storage, 'setItem'> = stylusHintStorage(), key = STYLUS_HINT_STORAGE_KEY): void {
  storage.setItem(key, JSON.stringify({ permanentlyDismissed: true, cooldownDismissals: 0, dismissedUntil: 0 }));
}

export function coolDownStylusHint(now = Date.now(), storage: Pick<Storage, 'getItem' | 'setItem'> = stylusHintStorage(),
  key = STYLUS_HINT_STORAGE_KEY): void {
  const preference = readStylusHintPreference(storage, key);
  const cooldownDismissals = preference.cooldownDismissals + 1;
  storage.setItem(key, JSON.stringify({
    permanentlyDismissed: cooldownDismissals >= 2,
    cooldownDismissals,
    dismissedUntil: cooldownDismissals >= 2 ? 0 : now + STYLUS_HINT_COOLDOWN_MS,
  } satisfies StylusHintPreference));
}

export class StylusHintTracker {
  penSeen = false;
  mouseStrokes = 0;
  blockedMouseAttempts = 0;

  resetBlockedAttempts(): void {
    this.mouseStrokes = 0;
    this.blockedMouseAttempts = 0;
  }

  observedStroke(pointerType: string, allowMouseAndTouchDraw: boolean): 'ink-hint' | 'allow-hint' | null {
    if (pointerType === 'pen') {
      this.penSeen = true;
      this.mouseStrokes = 0;
      this.blockedMouseAttempts = 0;
      return null;
    }
    if (pointerType !== 'mouse') {
      this.mouseStrokes = 0;
      this.blockedMouseAttempts = 0;
      return null;
    }
    if (!allowMouseAndTouchDraw) {
      this.mouseStrokes = 0;
      this.blockedMouseAttempts += 1;
      return this.blockedMouseAttempts === 3 ? 'allow-hint' : null;
    }
    this.blockedMouseAttempts = 0;
    this.mouseStrokes += 1;
    return this.mouseStrokes >= 5 ? 'ink-hint' : null;
  }

  blockedMouseAttempt(): 'allow-hint' | null {
    this.mouseStrokes = 0;
    this.blockedMouseAttempts += 1;
    return this.blockedMouseAttempts >= 3 ? 'allow-hint' : null;
  }
}
