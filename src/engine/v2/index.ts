import type { BrushPreset, Stroke, StrokePoint } from '../../types/ink';
import { activeRulerSnap, rulerSmoothingThreshold } from '../pressure';
import { buildDynamicsProfile, type DynamicsProfile } from './dynamicsProfile';
import { buildEllipticalNibOutline } from './ellipticalNibOutline';
import { modelStrokeV2, predictStrokeEnd } from './strokeModeler';
import { canonicalizeStrokePoint, V2_BRUSH_PROFILES } from './profiles';
import type { ModeledSample, V2BuildOptions, V2OutlineResult } from './types';

const emptyDynamics = (): DynamicsProfile =>
  ({ samples: [], flickStrength: 0, exitVelocity: 0, taperLength: 0, dotWeight: 0 });

function brushProfile(brush: BrushPreset) {
  const { kind } = brush;
  return kind === 'fountain' || kind === 'gel' || kind === 'ballpoint' ? V2_BRUSH_PROFILES[kind] : undefined;
}

type EngineStroke = Pick<Stroke, 'brush' | 'engineVersion' | 'rulerSnap' | 'snappedShape' | 'shape'>;

export function shouldUseInkEngineV2(stroke: EngineStroke, _previewLegacy = true): boolean {
  const { brush, engineVersion, snappedShape, shape } = stroke;
  return engineVersion !== 1 && (brush.kind === 'fountain' || brush.kind === 'gel' || brush.kind === 'ballpoint') &&
    !activeRulerSnap(stroke) && !snappedShape && !shape && brush.smoothing < rulerSmoothingThreshold;
}

export function buildModeledStrokeDynamicsV2(
  modeled: readonly ModeledSample[], brush: BrushPreset, pressureGamma: number, options: V2BuildOptions = {},
): DynamicsProfile {
  const profile = brushProfile(brush);
  return profile
    ? buildDynamicsProfile(predictStrokeEnd(modeled, brush), brush, profile, pressureGamma, options)
    : emptyDynamics();
}

export function buildStrokeDynamicsV2(
  points: readonly StrokePoint[], brush: BrushPreset, pressureGamma: number, options: V2BuildOptions = {},
): DynamicsProfile {
  const profile = brushProfile(brush);
  if (!profile) return emptyDynamics();
  const { modelSamples } = options;
  const modeled = typeof modelSamples === 'function'
    ? modelSamples(points.map(canonicalizeStrokePoint), brush, options)
    : modelSamples ?? modelStrokeV2(points, brush, profile, options);
  return buildModeledStrokeDynamicsV2(modeled, brush, pressureGamma, options);
}

export function buildStrokeOutlineV2(
  points: readonly StrokePoint[], brush: BrushPreset, pressureGamma: number, options: V2BuildOptions = {},
): V2OutlineResult {
  const profile = brushProfile(brush);
  if (!profile) return { outline: [], outlineSubpaths: [], outlineMode: 'polyline' };
  const { samples } = buildStrokeDynamicsV2(points, brush, pressureGamma, options);
  return buildEllipticalNibOutline(samples, profile, { variant: options.geometryVariant });
}

export { modelStrokeV2, predictStrokeEnd, StrokeModelerV2, WobbleSmoother } from './strokeModeler';
export { V2_BRUSH_PROFILES } from './profiles';
export {
  androidDpPerMsToMmPerSec,
  androidTiltToW3c,
  mmPerSecToAndroidDpPerMs,
  mmPerSecToWebPxPerMs,
  NullTrailPresenter,
  profileToBrushTipDescriptor,
  webPxPerMsToMmPerSec,
  w3cTiltToAndroid,
} from './platformAdapter';
export type { AndroidTiltOrientation } from './platformAdapter';
export type { BrushBehaviorSpec, BrushTipDescriptor, LowLatencyTrailPresenter, ModeledSample, V2BrushProfile, V2BuildOptions, V2OutlineResult, V2OutlineSample } from './types';
