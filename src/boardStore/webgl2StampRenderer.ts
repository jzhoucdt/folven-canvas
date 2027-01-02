import { adaptStrokeColorForSurface, drawStroke } from '../canvas/strokeRenderer';
import type { BrushPreset, Stroke } from '../types/ink';
import { prepareStrokeGeometry } from '../workers/inkGeometry';

const ATLAS_SIDE = 64;
const ATLAS_VARIANTS = 64;
const INSTANCE_FLOATS = 6;
const MAX_RECOVERY_RETRIES = 3;
const FRAME_RECOVERY_INTERVAL_MS = 250;
const TAU = 2 * Math.PI;
export const STAMP_ATLAS_BYTES = ATLAS_VARIANTS * ATLAS_SIDE * ATLAS_SIDE * 4;
export const STAMP_INSTANCE_BYTES = INSTANCE_FLOATS * Float32Array.BYTES_PER_ELEMENT;

export type TexturedBrushKind = 'pencil' | 'watercolor' | 'charcoal';
export type StampStroke = (Stroke | (Omit<Stroke, 'brush'> & {
  brush: Omit<BrushPreset, 'kind'> & { kind: 'watercolor' | 'charcoal' };
})) & {
  seed?: number;
  stampSpacing?: number;
  /** Arc length of the first sample within the original stroke, for clipped fragments. */
  arcLengthOffset?: number;
};

export interface StampViewport {
  width: number;
  height: number;
  scale: number;
  level: number;
  originX?: number;
  originY?: number;
  darkPaper?: boolean;
  previewLegacyWithV2?: boolean;
}

export interface StampRendererTelemetry {
  webglInitialized: boolean;
  atlasAllocatedBytes: number;
  targetAllocatedBytes: number;
  contextLossCount: number;
  contextRestoreCount: number;
  retryCount: number;
  drawCallCount: number;
  fallbackDrawCount: number;
  activeBackend: 'idle' | 'webgl2' | 'canvas2d-fallback' | 'webgl2-recovering';
}

type OutputContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type StampCanvas = HTMLCanvasElement | OffscreenCanvas;
type Rgba = readonly [number, number, number, number];

export interface StampRendererOptions {
  createCanvas?: (width: number, height: number) => StampCanvas;
  recoveryBackoffMs?: number | ((retry: number) => number);
  onRecovered?: () => void;
}

const brushProfiles = {
  pencil: { firstVariant: 0, variants: 24, spacing: .19, opacity: .61 },
  watercolor: { firstVariant: 24, variants: 24, spacing: .21, opacity: .35 },
  charcoal: { firstVariant: 48, variants: 16, spacing: .22, opacity: .76 },
} satisfies Record<TexturedBrushKind, { firstVariant: number; variants: number; spacing: number; opacity: number }>;

function textureKind(stroke: StampStroke): TexturedBrushKind | undefined {
  const { kind } = stroke.brush;
  if (kind === 'watercolor' || kind === 'charcoal') return kind;
  if (kind === 'pencil' && !stroke.shape && !stroke.snappedShape) return kind;
}

export function usesTexturedStamps(stroke: StampStroke): boolean {
  return textureKind(stroke) !== undefined;
}

function isLegacyStroke(stroke: StampStroke): stroke is Stroke {
  return stroke.brush.kind !== 'watercolor' && stroke.brush.kind !== 'charcoal';
}

function ordinalRandom(seed: number, ordinal: number): number {
  let value = seed ^ Math.imul(ordinal, 0x9e3779b1) ^ Math.imul(Math.floor(ordinal / 0x100000000), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

function strokeSeed(id: string): number {
  let seed = 2166136261;
  for (const char of id) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return seed;
}

function createStampAtlas(): Uint8Array<ArrayBuffer> {
  const pixels = new Uint8Array(STAMP_ATLAS_BYTES);
  for (let variant = 0; variant < ATLAS_VARIANTS; variant++) {
    const watercolor = variant >= 24 && variant < 48;
    const charcoal = variant >= 48;
    const aspect = .74 + (variant % 7) * .035;
    for (let y = 0; y < ATLAS_SIDE; y++) {
      for (let x = 0; x < ATLAS_SIDE; x++) {
        const pixel = y * ATLAS_SIDE + x;
        const noise = ordinalRandom(variant + 1, pixel) / 0x100000000;
        const radius = Math.hypot((2 * x + 1) / ATLAS_SIDE - 1, ((2 * y + 1) / ATLAS_SIDE - 1) / aspect);
        const edge = Math.max(0, Math.min(1, (1 - radius) * (watercolor ? 3 : 6)));
        const grain = watercolor ? .74 + noise * .26 : noise ** (charcoal ? 1.4 : 2.6);
        const alpha = Math.round(edge * grain * 255);
        const offset = (variant * ATLAS_SIDE ** 2 + pixel) * 4;
        pixels.fill(alpha, offset, offset + 4);
      }
    }
  }
  return pixels;
}

/** Distances use the original arc length. Clipping only limits which ordinals are emitted. */
function buildInstances(stroke: StampStroke, kind: TexturedBrushKind, viewport: StampViewport): Float32Array<ArrayBuffer> {
  const profile = brushProfiles[kind];
  const { size, opacity } = stroke.brush;
  const first = stroke.points[0];
  const { scale, width, height, originX = 0, originY = 0 } = viewport;
  const spacing = stroke.stampSpacing ?? Math.max(.125, size * profile.spacing);
  const stride = 2 ** Math.max(0, Math.ceil(Math.log2(1 / (spacing * scale))));
  const step = spacing * stride;
  if (!first || !(size > 0 && opacity > 0 && step > 0 && Number.isFinite(step))) return new Float32Array(0);
  const seed = stroke.seed ?? strokeSeed(stroke.id);
  const padding = size * scale;
  let data = new Float32Array(0);
  let used = 0;
  const append = (x: number, y: number, pressure: number, ordinal: number) => {
    const random = ordinalRandom(seed, ordinal);
    if (used === data.length) {
      const grown = new Float32Array(Math.max(64 * INSTANCE_FLOATS, data.length * 2));
      grown.set(data);
      data = grown;
    }
    const force = Math.max(0, Math.min(1, pressure));
    data[used++] = x;
    data[used++] = y;
    data[used++] = size * scale * (.52 + .48 * force) * (.88 + ((random >>> 8) & 255) / 1024);
    data[used++] = (random & 255) * TAU / 256;
    data[used++] = profile.firstVariant + ((random >>> 16) % profile.variants);
    data[used++] = Math.min(1, opacity) * profile.opacity * (.55 + .45 * force) * (.75 + (random >>> 24) / 1024);
  };

  let arc = stroke.arcLengthOffset ?? 0;
  let next = Math.ceil(arc / step);
  if (!Number.isSafeInteger(next)) return data;
  let last = first;
  let x = (first.x - originX) * scale;
  let y = (first.y - originY) * scale;
  if (next * step === arc && x >= -padding && x <= width + padding && y >= -padding && y <= height + padding) {
    append(x, y, first.pressure, next * stride);
  }
  if (next * step === arc) next++;
  for (let index = 1; index < stroke.points.length; index++) {
    const point = stroke.points[index];
    const dx = point.x - last.x;
    const dy = point.y - last.y;
    const length = Math.hypot(dx, dy);
    const end = arc + length;
    const pixelsX = dx * scale;
    const pixelsY = dy * scale;
    const clip = clipSegment(x, y, pixelsX, pixelsY, width, height, padding);
    if (length > 0 && clip) {
      const startSample = Math.max(next, Math.ceil((arc + clip[0] * length) / step));
      const endSample = Math.floor((arc + clip[1] * length) / step);
      if (Number.isSafeInteger(endSample)) {
        for (let sample = startSample; sample <= endSample; sample++) {
          const t = (sample * step - arc) / length;
          append(x + pixelsX * t, y + pixelsY * t, last.pressure + (point.pressure - last.pressure) * t, sample * stride);
        }
      }
    }
    next = Math.max(next, Math.floor(end / step) + 1);
    arc = end;
    last = point;
    x = (point.x - originX) * scale;
    y = (point.y - originY) * scale;
  }
  return data.subarray(0, used);
}

function clipSegment(x: number, y: number, dx: number, dy: number, width: number, height: number, padding: number): [number, number] | undefined {
  if ((dx === 0 && (x < -padding || x > width + padding)) || (dy === 0 && (y < -padding || y > height + padding))) return;
  const x1 = dx === 0 ? 0 : (-padding - x) / dx;
  const x2 = dx === 0 ? 1 : (width + padding - x) / dx;
  const y1 = dy === 0 ? 0 : (-padding - y) / dy;
  const y2 = dy === 0 ? 1 : (height + padding - y) / dy;
  const start = Math.max(0, Math.min(x1, x2), Math.min(y1, y2));
  const end = Math.min(1, Math.max(x1, x2), Math.max(y1, y2));
  if (start <= end) return [start, end];
}

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 center;
layout(location = 1) in float size;
layout(location = 2) in float rotation;
layout(location = 3) in float atlasIndex;
layout(location = 4) in float alpha;
uniform vec2 dimensions;
out vec2 uv;
flat out float variant;
flat out float strength;
void main() {
  uv = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 corner = (uv - vec2(0.5)) * size;
  float c = cos(rotation);
  float s = sin(rotation);
  vec2 pixel = center + mat2(c, s, -s, c) * corner;
  gl_Position = vec4(pixel / dimensions * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
  variant = atlasIndex;
  strength = alpha;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform highp sampler2DArray atlas;
uniform vec4 ink;
in vec2 uv;
flat in float variant;
flat in float strength;
out vec4 color;
void main() {
  color = texture(atlas, vec3(uv, variant)) * vec4(ink.rgb, 1.0) * (ink.a * strength);
}`;

interface StampResources {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  atlas: WebGLTexture;
  dimensions: WebGLUniformLocation;
  ink: WebGLUniformLocation;
}

function compileShader(gl: WebGL2RenderingContext, kind: number, source: string): WebGLShader {
  const shader = gl.createShader(kind);
  if (!shader) throw new Error('Stamp shader allocation failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  const info = gl.getShaderInfoLog(shader);
  gl.deleteShader(shader);
  throw new Error(`Stamp shader compilation failed: ${info}`);
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error('Stamp program allocation failed');
  let vertex: WebGLShader | undefined;
  let fragment: WebGLShader | undefined;
  try {
    vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`Stamp program linking failed: ${gl.getProgramInfoLog(program)}`);
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  } finally {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
  }
}

function createResources(gl: WebGL2RenderingContext): StampResources {
  const program = createProgram(gl);
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  const atlas = gl.createTexture();
  try {
    const dimensions = gl.getUniformLocation(program, 'dimensions');
    const ink = gl.getUniformLocation(program, 'ink');
    if (!vao || !buffer || !atlas || !dimensions || !ink) throw new Error('Stamp resources unavailable');
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    // x/y are one attribute. Size, rotation, atlas index and alpha are scalars.
    for (let index = 0; index < 5; index++) {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, index === 0 ? 2 : 1, gl.FLOAT, false, STAMP_INSTANCE_BYTES, index === 0 ? 0 : (index + 1) * 4);
      gl.vertexAttribDivisor(index, 1);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, ATLAS_SIDE, ATLAS_SIDE, ATLAS_VARIANTS, 0, gl.RGBA, gl.UNSIGNED_BYTE, createStampAtlas());
    if (gl.getError() !== gl.NO_ERROR) throw new Error('Stamp atlas upload failed');
    gl.uniform1i(gl.getUniformLocation(program, 'atlas'), 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    return { program, vao, buffer, atlas, dimensions, ink };
  } catch (error) {
    gl.deleteTexture(atlas);
    gl.deleteBuffer(buffer);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
    throw error;
  }
}

function parseHex(color: string): Rgba | undefined {
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) return;
  const hex = color.length <= 5 ? Array.from(color.slice(1), (digit) => digit.repeat(2)).join('') : color.slice(1);
  const channel = (index: number) => Number.parseInt(hex.slice(index, index + 2), 16) / 255;
  return [channel(0), channel(2), channel(4), hex.length === 8 ? channel(6) : 1];
}

function stampColor(stroke: StampStroke, darkPaper = false): string {
  return adaptStrokeColorForSurface(stroke.brush.color, darkPaper, 'pencil');
}

function resolveColor(ctx: OutputContext, color: string): Rgba | undefined {
  const hex = parseHex(color);
  if (hex) return hex;
  const previous = ctx.fillStyle;
  ctx.fillStyle = '#000000';
  ctx.fillStyle = color;
  const normalized = String(ctx.fillStyle);
  ctx.fillStyle = previous;
  const rgb = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(normalized);
  if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255, Number(rgb[4] ?? 1)];
  return parseHex(normalized);
}

function fillWatercolor(ctx: OutputContext, points: Stroke['points'], radius: number): void {
  let last = points[0];
  for (const point of points) {
    const dx = point.x - last.x;
    const dy = point.y - last.y;
    const length = Math.hypot(dx, dy);
    if (length > 0) {
      const x = -dy * radius / length;
      const y = dx * radius / length;
      ctx.moveTo(last.x + x, last.y + y);
      ctx.lineTo(last.x - x, last.y - y);
      ctx.lineTo(point.x - x, point.y - y);
      ctx.lineTo(point.x + x, point.y + y);
      ctx.closePath();
    }
    ctx.moveTo(point.x + radius, point.y);
    ctx.arc(point.x, point.y, radius, 0, TAU);
    last = point;
  }
  ctx.fill();
}

function drawCanvasTexture(ctx: OutputContext, stroke: StampStroke, kind: TexturedBrushKind, viewport: StampViewport): void {
  const { points, brush } = stroke;
  const first = points[0];
  if (!first || !(brush.size > 0 && brush.opacity > 0)) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, brush.opacity) * (kind === 'watercolor' ? .45 : .8);
  ctx.fillStyle = ctx.strokeStyle = stampColor(stroke, viewport.darkPaper);
  ctx.beginPath();
  if (kind === 'watercolor') fillWatercolor(ctx, points, brush.size / 2);
  else {
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = viewport.level < 0 ? 1 / viewport.scale : brush.size;
    if (points.length === 1) {
      ctx.arc(first.x, first.y, ctx.lineWidth / 2, 0, TAU);
      ctx.fill();
    } else {
      ctx.moveTo(first.x, first.y);
      for (let index = 1; index < points.length; index++) ctx.lineTo(points[index].x, points[index].y);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function defaultCanvas(width: number, height: number): StampCanvas {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function setWorldTransform(ctx: OutputContext, { scale, originX = 0, originY = 0 }: StampViewport): void {
  ctx.setTransform(scale, 0, 0, scale, -originX * scale, -originY * scale);
}

/** Worker-safe tile painter. The output context is separate because a canvas can only own one context mode. */
export class WebGL2StampRenderer {
  private readonly stats: StampRendererTelemetry = {
    webglInitialized: false, atlasAllocatedBytes: 0, targetAllocatedBytes: 0, contextLossCount: 0, contextRestoreCount: 0,
    retryCount: 0, drawCallCount: 0, fallbackDrawCount: 0, activeBackend: 'idle',
  };
  private canvas?: StampCanvas;
  private gl?: WebGL2RenderingContext;
  private resources?: StampResources;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private retryOnFrameAfter = 0;
  private awaitingUsableContext = false;
  private lost = false;
  private disposed = false;

  constructor(private readonly options: StampRendererOptions = {}) {}

  get telemetry(): Readonly<StampRendererTelemetry> { return { ...this.stats }; }
  get byteLength(): number { return this.stats.atlasAllocatedBytes + this.stats.targetAllocatedBytes; }

  /** Paint into the existing tile in stroke order with the viewport's world-to-tile transform. */
  renderStrokes(strokes: readonly StampStroke[], viewport: StampViewport, output: OutputContext): void {
    if (this.disposed || !Number.isFinite(viewport.scale) || !(viewport.scale > 0 && viewport.width > 0 && viewport.height > 0)) return;
    output.save();
    try {
      setWorldTransform(output, viewport);
      output.globalAlpha = 1;
      output.globalCompositeOperation = 'source-over';
      let start = 0;
      while (start < strokes.length) {
        const stroke = strokes[start];
        const kind = textureKind(stroke);
        if (!kind && isLegacyStroke(stroke)) {
          const geometry = prepareStrokeGeometry(stroke, viewport.scale, { previewLegacyWithV2: viewport.previewLegacyWithV2 });
          drawStroke(output, stroke, viewport.darkPaper, false, geometry);
          start++;
        } else if (kind && viewport.level < 0) {
          drawCanvasTexture(output, stroke, kind, viewport);
          start++;
        } else {
          let end = start + 1;
          while (end < strokes.length && textureKind(strokes[end])) end++;
          if (!this.renderTexturedRun(strokes, start, end, viewport, output)) {
            for (let index = start; index < end; index++) {
              const entry = strokes[index];
              const fallbackKind = textureKind(entry);
              if (!fallbackKind || !entry.points.length || !(entry.brush.size > 0 && entry.brush.opacity > 0)) continue;
              drawCanvasTexture(output, entry, fallbackKind, viewport);
              this.stats.fallbackDrawCount++;
            }
          }
          start = end;
        }
      }
    } finally {
      output.restore();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRetry();
    this.canvas?.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas?.removeEventListener('webglcontextrestored', this.onContextRestored);
    if (this.gl && this.resources && !this.gl.isContextLost()) {
      this.gl.deleteTexture(this.resources.atlas);
      this.gl.deleteBuffer(this.resources.buffer);
      this.gl.deleteVertexArray(this.resources.vao);
      this.gl.deleteProgram(this.resources.program);
    }
    this.canvas = this.gl = this.resources = undefined;
    this.stats.atlasAllocatedBytes = 0;
    this.stats.targetAllocatedBytes = 0;
    this.stats.activeBackend = 'idle';
  }

  private renderTexturedRun(strokes: readonly StampStroke[], start: number, end: number, viewport: StampViewport, output: OutputContext): boolean {
    if (this.stats.activeBackend === 'canvas2d-fallback' || (this.gl && this.checkContextLost(this.gl))) return false;
    const { width, height } = viewport;
    let drawn = false;
    try {
      for (let index = start; index < end; index++) {
        const stroke = strokes[index];
        const kind = textureKind(stroke);
        if (!kind) continue;
        const instances = buildInstances(stroke, kind, viewport);
        if (!instances.length) continue;
        const color = resolveColor(output, stampColor(stroke, viewport.darkPaper));
        if (!color) return false;
        if (!drawn && !this.prepareWebgl(width, height)) return false;
        const { gl, resources, canvas } = this;
        if (!gl || !resources || !canvas || this.checkContextLost(gl)) return false;
        if (!drawn) {
          if (canvas.width !== width) canvas.width = width;
          if (canvas.height !== height) canvas.height = height;
          this.stats.targetAllocatedBytes = width * height * 4;
          gl.viewport(0, 0, width, height);
          gl.uniform2f(resources.dimensions, width, height);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        gl.uniform4f(resources.ink, ...color);
        gl.bufferData(gl.ARRAY_BUFFER, instances, gl.STREAM_DRAW);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances.length / INSTANCE_FLOATS);
        this.stats.drawCallCount++;
        drawn = true;
      }
      if (drawn && this.gl && this.canvas) {
        if (this.checkContextLost(this.gl)) return false;
        output.setTransform(1, 0, 0, 1, 0, 0);
        try { output.drawImage(this.canvas, 0, 0); }
        finally { setWorldTransform(output, viewport); }
      }
      return true;
    } catch {
      if (this.gl) this.checkContextLost(this.gl);
      return false;
    }
  }

  private prepareWebgl(width: number, height: number): boolean {
    if (this.resources) return true;
    const retryOnFrame = this.attempts >= MAX_RECOVERY_RETRIES && Date.now() >= this.retryOnFrameAfter;
    if (this.stats.activeBackend === 'idle' || this.awaitingUsableContext || retryOnFrame) return this.initialize(width, height);
    return false;
  }

  private initialize(width: number, height: number): boolean {
    const recovering = this.stats.activeBackend === 'webgl2-recovering';
    try {
      if (!this.canvas) {
        this.canvas = (this.options.createCanvas ?? defaultCanvas)(width, height);
        this.canvas.addEventListener('webglcontextlost', this.onContextLost);
        this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
      }
      const gl = this.gl ?? (this.canvas.getContext('webgl2', {
        alpha: true, antialias: false, premultipliedAlpha: true,
      }) as WebGL2RenderingContext | null);
      if (gl === null) {
        this.stats.activeBackend = 'canvas2d-fallback';
        this.cancelRetry();
        return false;
      }
      this.gl = gl;
      if (this.checkContextLost(gl)) return false;
      this.awaitingUsableContext = false;
      this.resources = createResources(gl);
      this.stats.webglInitialized = true;
      this.stats.atlasAllocatedBytes = STAMP_ATLAS_BYTES;
      this.stats.targetAllocatedBytes = this.canvas.width * this.canvas.height * 4;
      this.stats.activeBackend = 'webgl2';
      if (this.lost) this.stats.contextRestoreCount++;
      this.lost = false;
      this.attempts = 0;
      this.cancelRetry();
      if (recovering) this.options.onRecovered?.();
      return true;
    } catch {
      if (!this.gl || !this.checkContextLost(this.gl)) this.beginRecovery(false, width, height);
      return false;
    }
  }

  private checkContextLost(gl: WebGL2RenderingContext): boolean {
    if (!gl.isContextLost()) return false;
    this.beginRecovery(true);
    return true;
  }

  private readonly onContextLost = (event: Event): void => {
    event.preventDefault();
    this.beginRecovery(true);
  };

  private readonly onContextRestored = (): void => {
    if (this.disposed || this.resources || !this.canvas || this.stats.activeBackend === 'canvas2d-fallback') return;
    this.attempts = 0;
    this.cancelRetry();
    this.initialize(this.canvas.width, this.canvas.height);
  };

  private beginRecovery(lost: boolean, width = this.canvas?.width ?? 1, height = this.canvas?.height ?? 1): void {
    if (this.disposed || this.stats.activeBackend === 'canvas2d-fallback') return;
    if (lost) this.awaitingUsableContext = true;
    if (lost && !this.lost) {
      this.lost = true;
      this.stats.contextLossCount++;
      this.attempts = 0;
    }
    this.resources = undefined;
    this.stats.atlasAllocatedBytes = 0;
    this.stats.targetAllocatedBytes = 0;
    this.stats.activeBackend = 'webgl2-recovering';
    if (this.attempts >= MAX_RECOVERY_RETRIES) {
      // Rendering can revisit a stalled context without starting another timer loop.
      this.retryOnFrameAfter = Date.now() + FRAME_RECOVERY_INTERVAL_MS;
      return;
    }
    if (this.retryTimer !== undefined) return;
    const backoff = this.options.recoveryBackoffMs ?? ((retry: number) => 50 * 2 ** (retry - 1));
    const delay = typeof backoff === 'number' ? backoff : backoff(this.attempts + 1);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.attempts++;
      this.stats.retryCount++;
      this.initialize(width, height);
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
