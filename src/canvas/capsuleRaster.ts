import RBush from 'rbush';
import type { BBox } from '../types/ink';
import { longCapsuleRingCount, type PreparedStrokeGeometry } from '../workers/inkGeometry';

type FillContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Capsule extends BBox {
  index: number;
}

export interface CommittedCapsulePixels {
  canvas: OffscreenCanvas;
  scale: number;
  offsetX: number;
  offsetY: number;
  bounds: BBox;
  color: string;
  alpha: number;
}

const blockPixels = 48;
const indexes = new WeakMap<PreparedStrokeGeometry, RBush<Capsule>>();
const committedPixels = new WeakMap<PreparedStrokeGeometry, CommittedCapsulePixels>();

export function retainCommittedCapsulePixels(geometry: PreparedStrokeGeometry, pixels: CommittedCapsulePixels): () => void {
  committedPixels.set(geometry, pixels);
  return () => {
    committedPixels.delete(geometry);
    pixels.canvas.width = pixels.canvas.height = 0;
  };
}

export function isLongCapsuleGeometry(geometry: PreparedStrokeGeometry | undefined): geometry is PreparedStrokeGeometry {
  return longCapsuleRingCount(geometry) > 0;
}

function getIndex(geometry: PreparedStrokeGeometry): RBush<Capsule> {
  const cached = indexes.get(geometry);
  if (cached) return cached;
  const capsules: Capsule[] = [];
  const bounds = (index: number) => ({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, index });
  const include = (box: Capsule, x: number, y: number) => {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  };
  if (geometry.outlineSubpathsFlat) {
    geometry.outlineSubpathsFlat.forEach((ring, index) => {
      if (!ring.length) return;
      const box = bounds(index);
      for (let i = 0; i < ring.length; i += 2) include(box, ring[i], ring[i + 1]);
      capsules.push(box);
    });
  } else {
    geometry.outlineSubpaths?.forEach((ring, index) => {
      if (!ring.length) return;
      const box = bounds(index);
      for (const [x, y] of ring) include(box, x, y);
      capsules.push(box);
    });
  }
  const tree = new RBush<Capsule>().load(capsules);
  indexes.set(geometry, tree);
  return tree;
}

function appendRing(path: Path2D, geometry: PreparedStrokeGeometry, index: number): void {
  const flat = geometry.outlineSubpathsFlat?.[index];
  if (flat) {
    path.moveTo(flat[0], flat[1]);
    for (let i = 2; i < flat.length; i += 2) path.lineTo(flat[i], flat[i + 1]);
  } else {
    const ring = geometry.outlineSubpaths![index];
    path.moveTo(ring[0][0], ring[0][1]);
    for (let i = 1; i < ring.length; i++) path.lineTo(ring[i][0], ring[i][1]);
  }
  path.closePath();
}

function mapBox(box: BBox, a: number, b: number, c: number, d: number, e: number, f: number): BBox {
  const x = box.minX * a + box.minY * c + e;
  const y = box.minX * b + box.minY * d + f;
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  const dx = a * width, dy = b * width, sx = c * height, sy = d * height;
  return {
    minX: x + Math.min(0, dx) + Math.min(0, sx), minY: y + Math.min(0, dy) + Math.min(0, sy),
    maxX: x + Math.max(0, dx) + Math.max(0, sx), maxY: y + Math.max(0, dy) + Math.max(0, sy),
  };
}

/**
 * Large compound paths can bottleneck native winding fills. Each disjoint integer pixel
 * block gets one winding fill with all contributing rings, preserving the stroke's union
 * and applying brush alpha once, including where capsules overlap.
 */
export function fillLongCapsuleStroke(ctx: FillContext, geometry: PreparedStrokeGeometry | undefined,
  deviceClip?: BBox, color?: string): boolean {
  if (!isLongCapsuleGeometry(geometry)) return false;
  const transform = ctx.getTransform?.();
  if (!transform || !ctx.canvas || !ctx.rect || !ctx.clip) return false;
  const { a, b, c, d, e, f } = transform;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return false;
  const pixels = committedPixels.get(geometry);
  let index = pixels ? undefined : getIndex(geometry);
  const bounds = pixels?.bounds ?? index!.toJSON();
  const device = mapBox(bounds, a, b, c, d, e, f);
  if (!Number.isFinite(device.minX + device.minY + device.maxX + device.maxY)) return false;
  const minX = Math.max(0, Math.floor(deviceClip?.minX ?? 0), Math.floor(device.minX) - 1);
  const minY = Math.max(0, Math.floor(deviceClip?.minY ?? 0), Math.floor(device.minY) - 1);
  const maxX = Math.min(ctx.canvas.width, Math.ceil(deviceClip?.maxX ?? Infinity), Math.ceil(device.maxX) + 1);
  const maxY = Math.min(ctx.canvas.height, Math.ceil(deviceClip?.maxY ?? Infinity), Math.ceil(device.maxY) + 1);
  if (maxX <= minX || maxY <= minY) return true;
  const inverse = [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det] as const;
  const fillBlock = (x: number, y: number, right: number, bottom: number) => {
    const search = mapBox({ minX: x - 1, minY: y - 1, maxX: right + 1, maxY: bottom + 1 }, ...inverse);
    index ??= getIndex(geometry);
    const hits = index.search(search);
    if (!hits.length) return;
    hits.sort((left, right) => left.index - right.index);
    const path = new Path2D();
    for (const hit of hits) appendRing(path, geometry, hit.index);
    ctx.save();
    ctx.resetTransform();
    ctx.beginPath();
    ctx.rect(x, y, right - x, bottom - y);
    ctx.clip();
    ctx.setTransform(a, b, c, d, e, f);
    ctx.fill(path, 'nonzero');
    ctx.restore();
  };
  const fillArea = (left: number, top: number, right: number, bottom: number) => {
    for (let y = top; y < bottom; y += blockPixels) {
      for (let x = left; x < right; x += blockPixels) {
        fillBlock(x, y, Math.min(right, x + blockPixels), Math.min(bottom, y + blockPixels));
      }
    }
  };
  if (pixels && b === 0 && c === 0 && a === pixels.scale && d === a && pixels.color === color &&
    pixels.alpha === ctx.globalAlpha && ctx.globalCompositeOperation === 'source-over') {
    const dx = e - pixels.offsetX, dy = f - pixels.offsetY;
    const left = Math.max(dx, minX), top = Math.max(dy, minY);
    const right = Math.min(dx + pixels.canvas.width, maxX), bottom = Math.min(dy + pixels.canvas.height, maxY);
    if (Number.isInteger(dx) && Number.isInteger(dy) && right > left && bottom > top) {
      ctx.save();
      ctx.resetTransform();
      ctx.globalAlpha = 1;
      ctx.drawImage(pixels.canvas, left - dx, top - dy, right - left, bottom - top, left, top, right - left, bottom - top);
      ctx.restore();
      fillArea(minX, minY, maxX, top);
      fillArea(minX, bottom, maxX, maxY);
      fillArea(minX, top, left, bottom);
      fillArea(right, top, maxX, bottom);
      return true;
    }
  }
  fillArea(minX, minY, maxX, maxY);
  return true;
}
