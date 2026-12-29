// Minimal valid WASM module exercising v128 SIMD instructions (i32x4.splat / v128.const).
const WASM_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
]);

// Minimal valid WASM module exercising Bulk Memory (memory.copy).
const WASM_BULK_MEMORY_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x03, 0x02, 0x01, 0x00,
  0x05, 0x03, 0x01, 0x00, 0x01,
  0x0a, 0x0e, 0x01, 0x0c, 0x00, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x0a, 0x00, 0x00, 0x0b,
]);

/**
 * Probes whether the runtime supports WASM SIMD (`v128`), WASM Bulk Memory,
 * and allows compiling/instantiating WASM under the active CSP.
 */
export function supportsPdfWasm(): boolean {
  if (
    typeof WebAssembly !== 'object' ||
    typeof WebAssembly.validate !== 'function' ||
    typeof WebAssembly.Module !== 'function' ||
    typeof WebAssembly.Instance !== 'function'
  ) {
    return false;
  }
  try {
    if (!WebAssembly.validate(WASM_SIMD_PROBE)) return false;
    if (!WebAssembly.validate(WASM_BULK_MEMORY_PROBE)) return false;
    // Compilation & instantiation verify CSP allows WASM (`wasm-unsafe-eval` or `unsafe-eval`).
    const module = new WebAssembly.Module(WASM_SIMD_PROBE);
    new WebAssembly.Instance(module);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the static `wasmUrl` directory (with trailing slash) serving
 * `openjpeg_nowasm_fallback.js`, `jbig2_nowasm_fallback.js`, and `.wasm` files.
 */
export function resolvePdfWasmUrl(): string {
  const rawBase = typeof import.meta.env?.BASE_URL === 'string' ? import.meta.env.BASE_URL : '/';
  const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const path = `${base}pdfjs-wasm/`;
  try {
    const href = globalThis.location?.href;
    if (typeof href === 'string' && href.length > 0 && href !== 'about:blank') {
      return new URL(path, href).href;
    }
  } catch {
    // Non-URL runtime (e.g. Node unit tests); fall back to root-relative path.
  }
  return path;
}
