import { getOpticalTier } from '../ui/glass/glassEngine';

type Interaction = 'pan' | 'write';
const slowFrameMs = 45;
const sustainedMs = 4_000;
const maxFrameGapMs = 250;
const dismissalKey = 'inkos:performance-satin-dismissed';
let promptVisible = false;
let dismissed = false;
try { dismissed = globalThis.sessionStorage?.getItem(dismissalKey) === '1'; } catch { /* storage optional */ }
const listeners = new Set<() => void>();

export function isPerformanceSatinPromptVisible(): boolean {
  return promptVisible;
}

export function subscribePerformanceSatinPrompt(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dismissPerformanceSatinPrompt(): void {
  dismissed = true;
  promptVisible = false;
  try { globalThis.sessionStorage?.setItem(dismissalKey, '1'); } catch { /* storage optional */ }
  for (const listener of listeners) listener();
}

function offerPerformanceSatin(): void {
  promptVisible = true;
  for (const listener of listeners) listener();
}

function canOfferPerformanceSatin(): boolean {
  return !dismissed && !promptVisible && getOpticalTier() !== 'satin';
}

export function createSlowInteractionDetector(onSustained = offerPerformanceSatin, eligible = canOfferPerformanceSatin) {
  let previous: Interaction | undefined;
  let previousQueuedAt = -Infinity;
  let slowMs = 0;
  return (interaction: Interaction, queuedAt: number, endedAt: number) => {
    const gap = queuedAt - previousQueuedAt;
    const continuous = previous === interaction && gap > 0 && gap <= maxFrameGapMs;
    const duration = endedAt - queuedAt;
    previous = interaction;
    previousQueuedAt = queuedAt;
    if (!continuous) slowMs = 0;
    if (duration <= slowFrameMs || !eligible()) {
      slowMs = 0;
      return;
    }
    slowMs += Math.min(duration, maxFrameGapMs);
    if (slowMs >= sustainedMs) {
      slowMs = 0;
      onSustained();
    }
  };
}
