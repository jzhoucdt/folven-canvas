/* Runtime APIs missing from Chrome 83 and older Android System WebView. */

function define(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

function relativeIndex(length: number, index: number): number {
  const offset = Math.trunc(+index) || 0;
  return offset < 0 ? length + offset : offset;
}

function hasOwn(target: object, key: PropertyKey): boolean {
  if (target == null) throw new TypeError('Cannot convert undefined or null to object');
  // biome-ignore lint/suspicious/noPrototypeBuiltins: Object.hasOwn is the API being polyfilled.
  return Object.prototype.hasOwnProperty.call(target, key);
}

function arrayAt(this: ArrayLike<unknown>, index: number): unknown {
  const length = Math.min(Math.max(Math.trunc(+this.length) || 0, 0), Number.MAX_SAFE_INTEGER);
  const offset = relativeIndex(length, index);
  return offset < 0 || offset >= length ? undefined : this[offset];
}

function stringAt(this: string, index: number): string | undefined {
  if (this == null) throw new TypeError('String.prototype.at requires a receiver');
  const value = `${this}`;
  const offset = relativeIndex(value.length, index);
  return offset < 0 || offset >= value.length ? undefined : value.charAt(offset);
}

function randomUUID(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function cloneError(): DOMException {
  return new DOMException('Value could not be cloned.', 'DataCloneError');
}

function cloneValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') throw cloneError();
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);

  let copy: unknown;
  if (value instanceof Date) {
    copy = new Date(value.getTime());
  } else if (value instanceof RegExp) {
    copy = new RegExp(value.source, value.flags);
  } else if (value instanceof ArrayBuffer) {
    copy = value.slice(0);
  } else if (ArrayBuffer.isView(value)) {
    const buffer = cloneValue(value.buffer, seen) as ArrayBuffer;
    if (value instanceof DataView) {
      copy = new DataView(buffer, value.byteOffset, value.byteLength);
    } else {
      const view = value as ArrayBufferView & { length: number };
      const View = view.constructor as new (buffer: ArrayBuffer, offset: number, length: number) => ArrayBufferView;
      copy = new View(buffer, view.byteOffset, view.length);
    }
  } else if (value instanceof Map) {
    const map = new Map<unknown, unknown>();
    seen.set(value, map);
    for (const [key, entry] of value) map.set(cloneValue(key, seen), cloneValue(entry, seen));
    return map;
  } else if (value instanceof Set) {
    const set = new Set<unknown>();
    seen.set(value, set);
    for (const entry of value) set.add(cloneValue(entry, seen));
    return set;
  } else if (Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]') {
    const record = value as Record<string, unknown>;
    const clone = Array.isArray(value) ? new Array(value.length) : {};
    seen.set(value, clone);
    for (const key of Object.keys(record)) {
      Object.defineProperty(clone, key, {
        value: cloneValue(record[key], seen), writable: true, enumerable: true, configurable: true,
      });
    }
    return clone;
  } else {
    throw cloneError();
  }
  seen.set(value, copy);
  return copy;
}

function structuredCloneFallback<T>(value: T, options?: StructuredSerializeOptions): T {
  // The synchronous fallback covers the app's data structures. Transfer needs browser support.
  if (options?.transfer?.length) throw cloneError();
  return cloneValue(value, new Map()) as T;
}

type Replacer = (substring: string, ...args: unknown[]) => string;

function replaceAll(this: string, search: string | RegExp, replacement: string | Replacer): string {
  if (this == null) throw new TypeError('String.prototype.replaceAll requires a receiver');
  const value = `${this}`;
  if (search instanceof RegExp && !search.global) throw new TypeError('replaceAll requires a global RegExp');
  const pattern = search instanceof RegExp ? search : new RegExp(`${search}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  return typeof replacement === 'function' ? value.replace(pattern, replacement) : value.replace(pattern, replacement);
}

function abortError(): DOMException {
  return new DOMException('This operation was aborted', 'AbortError');
}

function installAbortReason(): void {
  if ('reason' in AbortSignal.prototype) return;
  const reasons = new WeakMap<AbortSignal, unknown>();
  const abort = AbortController.prototype.abort;
  Object.defineProperty(AbortSignal.prototype, 'reason', {
    configurable: true,
    get(this: AbortSignal) { return reasons.get(this); },
  });
  define(AbortController.prototype, 'abort', function (this: AbortController, reason: unknown = abortError()) {
    if (!this.signal.aborted) reasons.set(this.signal, reason);
    abort.call(this, reason);
  });
}

function throwIfAborted(this: AbortSignal): void {
  if (this.aborted) throw this.reason === undefined ? abortError() : this.reason;
}

function abortSignalAny(signals: Iterable<AbortSignal>): AbortSignal {
  const list = Array.from(signals);
  const controller = new AbortController();
  const aborted = list.find((signal) => signal.aborted);
  if (aborted) {
    controller.abort(aborted.reason);
    return controller.signal;
  }
  const listeners = new Map<AbortSignal, () => void>();
  for (const signal of new Set(list)) {
    const onAbort = () => {
      for (const [source, listener] of listeners) source.removeEventListener('abort', listener);
      listeners.clear();
      controller.abort(signal.reason);
    };
    listeners.set(signal, onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

function abortSignalTimeout(milliseconds: number): AbortSignal {
  const delay = Math.trunc(+milliseconds);
  if (!Number.isSafeInteger(delay) || delay < 0) throw new TypeError('Invalid timeout');
  const controller = new AbortController();
  const maxDelay = 0x7fffffff;
  const schedule = (remaining: number) => {
    globalThis.setTimeout(() => {
      if (remaining > maxDelay) schedule(remaining - maxDelay);
      else controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    }, Math.min(remaining, maxDelay));
  };
  schedule(delay);
  return controller.signal;
}

function urlCanParse(url: string | URL, base?: string | URL): boolean {
  const input = `${url}`;
  const baseUrl = base === undefined ? undefined : `${base}`;
  try {
    new URL(input, baseUrl);
    return true;
  } catch {
    return false;
  }
}

function replaceChildren(this: ParentNode, ...nodes: Array<Node | string>): void {
  const fragment = (this.ownerDocument ?? document).createDocumentFragment();
  for (const node of nodes) {
    if (typeof node !== 'string' && node.contains(this)) {
      throw new DOMException('The new child contains the parent.', 'HierarchyRequestError');
    }
  }
  fragment.append(...nodes);
  while (this.firstChild) this.removeChild(this.firstChild);
  this.appendChild(fragment);
}

function responseJson(data: unknown, init?: ResponseInit): Response {
  const body = JSON.stringify(data);
  if (body === undefined) throw new TypeError('The data is not JSON serializable');
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(body, { ...init, headers });
}

export function applyPolyfills(): void {
  if (typeof Object.hasOwn !== 'function') define(Object, 'hasOwn', hasOwn);
  if (typeof Array.prototype.at !== 'function') define(Array.prototype, 'at', arrayAt);
  if (typeof String.prototype.at !== 'function') define(String.prototype, 'at', stringAt);
  if (typeof globalThis.crypto?.getRandomValues === 'function' && typeof globalThis.crypto.randomUUID !== 'function') {
    define(globalThis.crypto, 'randomUUID', randomUUID);
  }
  if (typeof globalThis.structuredClone !== 'function') define(globalThis, 'structuredClone', structuredCloneFallback);
  if (typeof String.prototype.replaceAll !== 'function') define(String.prototype, 'replaceAll', replaceAll);
  if (typeof AbortSignal === 'function' && typeof AbortController === 'function') {
    installAbortReason();
    if (typeof AbortSignal.prototype.throwIfAborted !== 'function') define(AbortSignal.prototype, 'throwIfAborted', throwIfAborted);
    if (typeof AbortSignal.any !== 'function') define(AbortSignal, 'any', abortSignalAny);
    if (typeof AbortSignal.timeout !== 'function') define(AbortSignal, 'timeout', abortSignalTimeout);
  }
  if (typeof URL === 'function' && typeof URL.canParse !== 'function') define(URL, 'canParse', urlCanParse);
  if (typeof Element === 'function' && typeof Element.prototype.replaceChildren !== 'function') {
    define(Element.prototype, 'replaceChildren', replaceChildren);
  }
  if (typeof DocumentFragment === 'function' && typeof DocumentFragment.prototype.replaceChildren !== 'function') {
    define(DocumentFragment.prototype, 'replaceChildren', replaceChildren);
  }
  if (typeof Response === 'function' && typeof Response.json !== 'function') define(Response, 'json', responseJson);
}

applyPolyfills();
