// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyPolyfills } from '../polyfills';

const restore: Array<() => void> = [];

function hide(target: object, key: PropertyKey): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Reflect.deleteProperty(target, key);
  restore.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}

afterEach(() => {
  while (restore.length) restore.pop()?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Chrome 83 polyfills', () => {
  it('keeps existing implementations and installs non-enumerable methods only once', () => {
    const nativeArrayAt = Array.prototype.at;
    hide(Object, 'hasOwn');
    applyPolyfills();
    const installed = Object.hasOwn;
    applyPolyfills();
    expect(Array.prototype.at).toBe(nativeArrayAt);
    expect(Object.hasOwn).toBe(installed);
    expect(Object.getOwnPropertyDescriptor(Object, 'hasOwn')?.enumerable).toBe(false);
  });

  it('installs Object.hasOwn', () => {
    hide(Object, 'hasOwn');
    applyPolyfills();
    expect(Object.hasOwn({ a: 1 }, 'a')).toBe(true);
    expect(Object.hasOwn(Object.create({ a: 1 }), 'a')).toBe(false);
    expect(() => Object.hasOwn(null as unknown as object, 'a')).toThrow(TypeError);
  });

  it('installs Array.prototype.at', () => {
    hide(Array.prototype, 'at');
    applyPolyfills();
    expect([1, 2, 3].at(0)).toBe(1);
    expect([1, 2, 3].at(-1.5)).toBe(3);
    expect([1, 2, 3].at(-5)).toBeUndefined();
    expect([1, 2, 3].at(Infinity)).toBeUndefined();
  });

  it('installs String.prototype.at', () => {
    hide(String.prototype, 'at');
    applyPolyfills();
    expect('abc'.at(0)).toBe('a');
    expect('abc'.at(-1)).toBe('c');
    expect('abc'.at(3)).toBeUndefined();
    expect('abc'.at(-4)).toBeUndefined();
    expect('😀'.at(1)).toBe('\ude00');
  });

  it('installs crypto.randomUUID with the RFC 4122 version and variant bits', () => {
    hide(crypto, 'randomUUID');
    hide(Object.getPrototypeOf(crypto), 'randomUUID');
    applyPolyfills();
    const first = crypto.randomUUID();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(crypto.randomUUID()).not.toBe(first);
  });

  it('can install the other APIs when crypto is unavailable', () => {
    vi.stubGlobal('crypto', undefined);
    expect(applyPolyfills).not.toThrow();
  });

  it('clones persisted data, preserving cycles, shared references and typed array view ranges', () => {
    hide(globalThis, 'structuredClone');
    applyPolyfills();
    const typed = new Uint8Array([7, 8, 9, 10]);
    const view = new DataView(typed.buffer, 1, 2);
    const date = new Date(1700000000000);
    const value = {
      array: [1, { x: 2 }], typed, view, date, dates: [date], regex: /a+b/gi,
      map: new Map([[date, { v: 1 }]]), set: new Set([date]), self: {} as object,
    };
    value.self = value;

    const copy = structuredClone(value);
    expect(copy).not.toBe(value);
    expect(copy.self).toBe(copy);
    expect(copy.array).toEqual(value.array);
    expect(copy.array[1]).not.toBe(value.array[1]);
    expect(copy.date).toEqual(date);
    expect(copy.date).not.toBe(date);
    expect(copy.dates[0]).toBe(copy.date);
    expect(copy.regex).toEqual(value.regex);
    expect(copy.map.get(copy.date)).toEqual({ v: 1 });
    expect(copy.set.has(copy.date)).toBe(true);
    expect(copy.typed).toEqual(typed);
    expect(copy.typed.buffer).not.toBe(typed.buffer);
    expect(copy.view.buffer).toBe(copy.typed.buffer);
    expect(copy.view.byteLength).toBe(2);
    expect(copy.view.getUint8(0)).toBe(8);
  });

  it('clones __proto__ as data and rejects uncloneable values', () => {
    hide(globalThis, 'structuredClone');
    applyPolyfills();
    const copy = structuredClone({ ['__proto__']: { marker: true } });
    expect(Object.hasOwn(copy, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(() => structuredClone({ fn: () => 1 })).toThrow(/could not be cloned/i);
  });

  it('installs AbortSignal.prototype.throwIfAborted and preserves explicit null reasons', () => {
    hide(AbortSignal.prototype, 'throwIfAborted');
    applyPolyfills();
    const controller = new AbortController();
    expect(() => controller.signal.throwIfAborted()).not.toThrow();
    controller.abort(null);
    let thrown: unknown;
    try { controller.signal.throwIfAborted(); } catch (reason) { thrown = reason; }
    expect(thrown).toBeNull();
  });

  it('exposes abort reasons to listeners synchronously on older AbortSignal implementations', () => {
    const nativeAbort = AbortController.prototype.abort;
    restore.push(() => Object.defineProperty(AbortController.prototype, 'abort', { value: nativeAbort }));
    hide(AbortSignal.prototype, 'reason');
    applyPolyfills();
    const controller = new AbortController();
    const onAbort = vi.fn(() => controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort);
    const reason = new Error('stop');
    controller.abort(reason);
    controller.abort(new Error('later'));
    expect(onAbort.mock.results).toEqual([{ type: 'return', value: reason }]);
    expect(controller.signal.reason).toBe(reason);
  });

  it('installs AbortSignal.any and removes listeners on abort', () => {
    hide(AbortSignal, 'any');
    applyPolyfills();
    expect(AbortSignal.any([]).aborted).toBe(false);

    const first = new AbortController();
    const second = new AbortController();
    const remove = vi.spyOn(second.signal, 'removeEventListener');
    const combined = AbortSignal.any([first.signal, second.signal]);
    expect(combined.aborted).toBe(false);
    const reason = new Error('stop');
    first.abort(reason);
    expect(combined.reason).toBe(reason);
    expect(AbortSignal.any([first.signal]).reason).toBe(reason);
    expect(remove).toHaveBeenCalled();
  });

  it('installs AbortSignal.timeout with a TimeoutError reason', () => {
    vi.useFakeTimers();
    hide(AbortSignal, 'timeout');
    applyPolyfills();
    for (const delay of [-1, NaN, Infinity]) expect(() => AbortSignal.timeout(delay)).toThrow(TypeError);
    const signal = AbortSignal.timeout(500);
    vi.advanceTimersByTime(499);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(DOMException);
    expect(signal.reason.name).toBe('TimeoutError');
  });

  it('installs URL.canParse', () => {
    hide(URL, 'canParse');
    applyPolyfills();
    expect(URL.canParse('https://example.com/path?q=1')).toBe(true);
    expect(URL.canParse('/path', 'https://example.com')).toBe(true);
    expect(URL.canParse('/path')).toBe(false);
    expect(URL.canParse(new URL('https://example.com'))).toBe(true);
  });

  it('installs replaceChildren on elements and document fragments', () => {
    hide(Element.prototype, 'replaceChildren');
    hide(DocumentFragment.prototype, 'replaceChildren');
    applyPolyfills();
    for (const container of [document.createElement('div'), document.createDocumentFragment()]) {
      const child = document.createElement('span');
      child.textContent = 'child';
      container.append(child, ' old');
      container.replaceChildren('new ', child);
      expect(container.textContent).toBe('new child');
      expect(container.lastChild).toBe(child);
      expect(() => container.replaceChildren(container)).toThrow();
      expect(container.textContent).toBe('new child');
      container.replaceChildren();
      expect(container.childNodes).toHaveLength(0);
    }
  });

  it('installs String.prototype.replaceAll for literal and regexp patterns', () => {
    hide(String.prototype, 'replaceAll');
    applyPolyfills();
    expect('a.b.c'.replaceAll('.', '-')).toBe('a-b-c');
    expect('a1b22c'.replaceAll(/[0-9]+/g, '#')).toBe('a#b#c');
    expect('abc'.replaceAll('b', (match) => match.toUpperCase())).toBe('aBc');
    expect('ab'.replaceAll('', '$&-')).toBe('-a-b-');
    expect(() => 'abc'.replaceAll(/b/, 'x')).toThrow(TypeError);
  });

  it('installs Response.json and preserves a caller-supplied content type', async () => {
    hide(Response, 'json');
    applyPolyfills();
    const response = Response.json({ ok: true }, { status: 201 });
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ ok: true });
    expect(Response.json({}, { headers: { 'Content-Type': 'application/problem+json' } }).headers.get('content-type'))
      .toBe('application/problem+json');
  });
});
