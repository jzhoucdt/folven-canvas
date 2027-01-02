import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STAMP_ATLAS_BYTES, STAMP_INSTANCE_BYTES, type StampStroke, type StampViewport, WebGL2StampRenderer,
} from '../webgl2StampRenderer';

const viewport: StampViewport = { width: 48, height: 32, scale: 1, level: 0 };

function makeStroke(kind: StampStroke['brush']['kind'], id: string = kind): StampStroke {
  const point = (x: number) => ({ x, y: 10, pressure: .7, tiltX: 0, tiltY: 0, timestamp: x });
  return {
    id, targetId: 'board:gate-3', layerId: 'ink', seed: 418,
    brush: { id: kind, name: kind, kind, size: 4, color: '#654321', opacity: .8, smoothing: 0 },
    points: [point(0), point(32)], bbox: { minX: 0, minY: 6, maxX: 36, maxY: 14 },
    createdAt: 0, updatedAt: 0, cluster_id: null, dirty: false,
  } as StampStroke;
}

function mockGl() {
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TEXTURE_2D_ARRAY: 0x8c1a, RGBA8: 0x8058, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812f, ARRAY_BUFFER: 0x8892, FLOAT: 0x1406, STREAM_DRAW: 0x88e0,
    BLEND: 0x0be2, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, COLOR_BUFFER_BIT: 0x4000, TRIANGLE_STRIP: 5,
    NO_ERROR: 0,
    createShader: vi.fn(() => ({})), shaderSource: vi.fn(), compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true), getShaderInfoLog: vi.fn(), deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})), attachShader: vi.fn(), linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true), getProgramInfoLog: vi.fn(), deleteProgram: vi.fn(),
    createVertexArray: vi.fn(() => ({})), bindVertexArray: vi.fn(), deleteVertexArray: vi.fn(),
    createBuffer: vi.fn(() => ({})), bindBuffer: vi.fn(), deleteBuffer: vi.fn(),
    createTexture: vi.fn(() => ({})), activeTexture: vi.fn(), bindTexture: vi.fn(), deleteTexture: vi.fn(),
    getUniformLocation: vi.fn(() => ({})), useProgram: vi.fn(), uniform1i: vi.fn(), uniform2f: vi.fn(), uniform4f: vi.fn(),
    enableVertexAttribArray: vi.fn(), vertexAttribPointer: vi.fn(), vertexAttribDivisor: vi.fn(),
    getError: vi.fn(() => 0), texParameteri: vi.fn(), texImage3D: vi.fn(),
    enable: vi.fn(), blendFunc: vi.fn(), clearColor: vi.fn(), clear: vi.fn(), viewport: vi.fn(),
    bufferData: vi.fn<(target: number, data: Float32Array, usage: number) => void>(), drawArraysInstanced: vi.fn(),
    isContextLost: vi.fn(() => false),
  };
}

class TestCanvas extends EventTarget {
  width = viewport.width;
  height = viewport.height;
  readonly getContext: ReturnType<typeof vi.fn<(type: string) => ReturnType<typeof mockGl> | null>>;

  constructor(gl: ReturnType<typeof mockGl> | null) {
    super();
    this.getContext = vi.fn(() => gl);
  }
}

const renderers: WebGL2StampRenderer[] = [];

function fixture(supported = true) {
  const gl = mockGl();
  const canvas = new TestCanvas(supported ? gl : null);
  const createCanvas = vi.fn(() => canvas as unknown as OffscreenCanvas);
  const widths: number[] = [];
  const ctx = {
    save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), drawImage: vi.fn(),
    beginPath: vi.fn(), closePath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), fill: vi.fn(),
    fillRect: vi.fn(), setLineDash: vi.fn(), lineWidth: 0, fillStyle: '', strokeStyle: '',
    stroke: vi.fn(() => { widths.push(ctx.lineWidth); }),
  };
  const renderer = new WebGL2StampRenderer({ createCanvas, recoveryBackoffMs: 0 });
  renderers.push(renderer);
  return {
    gl, canvas, createCanvas, ctx, renderer, widths,
    render: (strokes: readonly StampStroke[], view: StampViewport = viewport) => {
      renderer.renderStrokes(strokes, view, ctx as unknown as OffscreenCanvasRenderingContext2D);
    },
  };
}

function loseContext({ gl, canvas }: ReturnType<typeof fixture>) {
  gl.isContextLost.mockReturnValue(true);
  const event = new Event('webglcontextlost', { cancelable: true });
  const prevented = vi.spyOn(event, 'preventDefault');
  canvas.dispatchEvent(event);
  expect(prevented).toHaveBeenCalledOnce();
  expect(event.defaultPrevented).toBe(true);
}

function restoreContext({ gl, canvas }: ReturnType<typeof fixture>) {
  gl.isContextLost.mockReturnValue(false);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
}

function instanceRows(data: Float32Array): number[][] {
  const stride = STAMP_INSTANCE_BYTES / Float32Array.BYTES_PER_ELEMENT;
  return Array.from({ length: data.length / stride }, (_, index) => [...data.subarray(index * stride, (index + 1) * stride)]);
}

beforeEach(() => {
  vi.stubGlobal('Path2D', class {
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    closePath() {}
  });
});

afterEach(() => {
  for (const renderer of renderers.splice(0)) renderer.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('lazy worker stamp renderer', () => {
  it('keeps a 50-stroke solid-pen canvas free of WebGL and atlas allocations', () => {
    const { renderer, createCanvas, gl, ctx, render } = fixture();
    const solidPens = ['gel', 'fountain', 'ballpoint'] as const;
    render(Array.from({ length: 50 }, (_, index) => makeStroke(solidPens[index % solidPens.length], `stroke-${index}`)));
    expect(ctx.fill).toHaveBeenCalledTimes(50);
    render([makeStroke('highlighter'), makeStroke('engineering'), makeStroke('neon')]);
    expect(ctx.fill).toHaveBeenCalledTimes(51);
    expect(ctx.stroke).toHaveBeenCalled();
    expect(createCanvas).not.toHaveBeenCalled();
    expect(gl.texImage3D).not.toHaveBeenCalled();
    expect(renderer.telemetry).toMatchObject({ webglInitialized: false, atlasAllocatedBytes: 0, activeBackend: 'idle' });
  });

  it.each(['pencil', 'watercolor', 'charcoal'] as const)('allocates exactly a premultiplied 1 MiB atlas on the first visible %s draw', (kind) => {
    const { renderer, createCanvas, canvas, gl, ctx, render } = fixture();
    const stroke = makeStroke(kind);
    render([stroke], { ...viewport, originX: 100 });
    expect(createCanvas).not.toHaveBeenCalled();
    render([stroke]);
    expect(canvas.getContext).toHaveBeenCalledExactlyOnceWith('webgl2', {
      alpha: true, antialias: false, premultipliedAlpha: true,
    });
    expect(STAMP_ATLAS_BYTES).toBe(1_048_576);
    expect(STAMP_INSTANCE_BYTES).toBe(24);
    expect(renderer.telemetry).toMatchObject({ webglInitialized: true, atlasAllocatedBytes: 1_048_576, activeBackend: 'webgl2' });
    const [target, mip, internalFormat, width, height, layers, , format, scalar, pixels] = gl.texImage3D.mock.calls[0];
    expect([target, mip, internalFormat, width, height, layers, format, scalar]).toEqual([
      gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 64, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE,
    ]);
    expect(pixels).toBeInstanceOf(Uint8Array);
    expect(pixels.byteLength).toBe(1_048_576);
    expect(pixels.some((value: number, index: number) => value > pixels[index - index % 4 + 3])).toBe(false);
    expect(gl.blendFunc).toHaveBeenCalledWith(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const instances = gl.bufferData.mock.calls[0][1];
    expect(instances).toBeInstanceOf(Float32Array);
    expect(gl.drawArraysInstanced).toHaveBeenCalledWith(gl.TRIANGLE_STRIP, 0, 4, instances.byteLength / 24);
    expect(gl.vertexAttribDivisor.mock.calls).toEqual([[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]);
    expect(ctx.drawImage).toHaveBeenCalledWith(canvas, 0, 0);
    render([stroke]);
    expect(gl.bufferData.mock.calls[1][1]).toEqual(instances);
    render([{ ...stroke, seed: stroke.seed! + 1 }]);
    expect(gl.bufferData.mock.calls[2][1]).not.toEqual(instances);
    expect(gl.texImage3D).toHaveBeenCalledOnce();
  });

  it('decimates absolute arc-length ordinals and keeps stamps aligned across tile seams and clipped fragments', () => {
    const { gl, render } = fixture();
    const stroke = { ...makeStroke('pencil'), stampSpacing: .5 };
    render([stroke]);
    render([stroke], { ...viewport, scale: .5 });
    const native = instanceRows(gl.bufferData.mock.calls[0][1]);
    const reduced = instanceRows(gl.bufferData.mock.calls[1][1]);
    expect(native).toHaveLength(33);
    expect(reduced).toHaveLength(17);
    for (const [index, row] of reduced.entries()) {
      const [x, y, size, ...random] = native[index * 2];
      expect(row).toEqual([x / 2, y / 2, size / 2, ...random]);
    }

    const right = { ...viewport, width: 16, originX: 16 };
    render([stroke], { ...viewport, width: 16 });
    render([stroke], right);
    const fragment = { ...stroke, arcLengthOffset: 10.25, points: [{ ...stroke.points[0], x: 10.25 }, stroke.points[1]] };
    render([fragment], right);
    const leftRows = instanceRows(gl.bufferData.mock.calls[2][1]);
    const rightRows = instanceRows(gl.bufferData.mock.calls[3][1]);
    expect(rightRows).toEqual(instanceRows(gl.bufferData.mock.calls[4][1]));
    expect(leftRows.filter(([x]) => x >= 12)).toEqual(
      rightRows.filter(([x]) => x <= 4).map(([x, ...rest]) => [x + 16, ...rest]),
    );
  });

  it('collapses coarse watercolor to a fill and pencil and charcoal to one-pixel ribbons', () => {
    const { createCanvas, gl, renderer, ctx, widths, render } = fixture();
    render((['watercolor', 'pencil', 'charcoal'] as const).map((kind) => makeStroke(kind)), {
      ...viewport, level: -2, scale: .25,
    });
    expect(ctx.fill).toHaveBeenCalledOnce();
    expect(widths).toEqual([4, 4]);
    expect(createCanvas).not.toHaveBeenCalled();
    expect(gl.drawArraysInstanced).not.toHaveBeenCalled();
    expect(renderer.telemetry).toMatchObject({ webglInitialized: false, atlasAllocatedBytes: 0 });
  });
});

describe('WebGL2 context loss and recovery', () => {
  it('renders through repeated sleep/wake cycles and rebuilds the entire WebGL pipeline on every restore', () => {
    vi.useFakeTimers();
    const harness = fixture();
    const { renderer, gl, ctx, render } = harness;
    const stroke = makeStroke('pencil');
    render([stroke]);
    for (let cycle = 1; cycle <= 3; cycle++) {
      loseContext(harness);
      expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2-recovering', atlasAllocatedBytes: 0, contextLossCount: cycle });
      render([stroke]);
      expect(ctx.stroke).toHaveBeenCalledTimes(cycle);
      expect(gl.drawArraysInstanced).toHaveBeenCalledTimes(cycle);
      restoreContext(harness);
      expect(renderer.telemetry).toMatchObject({
        activeBackend: 'webgl2', atlasAllocatedBytes: 1_048_576, contextRestoreCount: cycle, fallbackDrawCount: cycle,
      });
      expect(gl.texImage3D).toHaveBeenCalledTimes(cycle + 1);
      expect(gl.texImage3D.mock.calls[cycle][9].byteLength).toBe(1_048_576);
      expect(gl.createVertexArray).toHaveBeenCalledTimes(cycle + 1);
      expect(gl.createBuffer).toHaveBeenCalledTimes(cycle + 1);
      expect(gl.compileShader).toHaveBeenCalledTimes(2 * (cycle + 1));
      render([stroke]);
      expect(gl.drawArraysInstanced).toHaveBeenCalledTimes(cycle + 1);
    }
    vi.runAllTimers();
    expect(renderer.telemetry.retryCount).toBe(0);
  });

  it('bounds timer retries and can still recover in a later frame without a restore event', () => {
    vi.useFakeTimers();
    const harness = fixture();
    const { renderer, gl, render } = harness;
    const stroke = makeStroke('charcoal');
    render([stroke]);
    loseContext(harness);
    vi.runAllTimers();
    expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2-recovering', retryCount: 3, contextRestoreCount: 0 });
    render([stroke]);
    vi.runAllTimers();
    expect(renderer.telemetry.retryCount).toBe(3);
    gl.isContextLost.mockReturnValue(false);
    render([stroke]);
    expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2', retryCount: 3, contextRestoreCount: 1, atlasAllocatedBytes: 1_048_576 });

    loseContext(harness);
    gl.isContextLost.mockReturnValue(false);
    vi.runAllTimers();
    expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2', retryCount: 4, contextRestoreCount: 2, atlasAllocatedBytes: 1_048_576 });
  });

  it('retries transient initialization errors and permanently falls back only on a null context', () => {
    vi.useFakeTimers();
    const temporary = fixture();
    const stroke = makeStroke('watercolor');
    temporary.gl.getShaderParameter.mockReturnValueOnce(false);
    temporary.render([stroke]);
    expect(temporary.ctx.fill).toHaveBeenCalledOnce();
    expect(temporary.renderer.telemetry.activeBackend).toBe('webgl2-recovering');
    vi.runAllTimers();
    temporary.render([stroke]);
    expect(temporary.renderer.telemetry).toMatchObject({ activeBackend: 'webgl2', retryCount: 1, drawCallCount: 1, fallbackDrawCount: 1 });

    const unsupported = fixture(false);
    unsupported.render([stroke]);
    unsupported.canvas.getContext.mockReturnValue(unsupported.gl);
    unsupported.canvas.dispatchEvent(new Event('webglcontextrestored'));
    unsupported.render([stroke]);
    vi.runAllTimers();
    expect(unsupported.canvas.getContext).toHaveBeenCalledOnce();
    expect(unsupported.ctx.fill).toHaveBeenCalledTimes(2);
    expect(unsupported.renderer.telemetry).toMatchObject({
      activeBackend: 'canvas2d-fallback', webglInitialized: false, atlasAllocatedBytes: 0, retryCount: 0, fallbackDrawCount: 2,
    });
  });

  it('revisits initialization on a later frame after transient resource failures exhaust timer retries', () => {
    vi.useFakeTimers();
    const { gl, renderer, render } = fixture();
    const stroke = makeStroke('pencil');
    gl.getShaderParameter.mockReturnValue(false);
    render([stroke]);
    vi.runAllTimers();
    expect(gl.compileShader).toHaveBeenCalledTimes(4);
    expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2-recovering', retryCount: 3, contextLossCount: 0 });
    render([stroke]);
    expect(gl.compileShader).toHaveBeenCalledTimes(4);
    gl.getShaderParameter.mockReturnValue(true);
    vi.advanceTimersByTime(250);
    render([stroke]);
    expect(renderer.telemetry).toMatchObject({ activeBackend: 'webgl2', retryCount: 3, contextLossCount: 0, drawCallCount: 1 });
  });
});
