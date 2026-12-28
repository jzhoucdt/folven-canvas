import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBlobAsArrayBuffer } from '../blobArrayBuffer';

const originalBlobArrayBuffer = Blob.prototype.arrayBuffer;

function makeLegacyBlob(bytes: Uint8Array): Blob {
  const blob = new Blob([bytes.slice()]);
  Object.defineProperty(blob, 'arrayBuffer', { value: undefined, configurable: true });
  return blob;
}

class MockFileReader {
  static handler: (reader: MockFileReader, blob: Blob) => void = () => undefined;
  result: string | ArrayBuffer | null = null;
  error: DOMException | null = null;
  onload: ((this: FileReader, ev: ProgressEvent<FileReader>) => unknown) | null = null;
  onerror: ((this: FileReader, ev: ProgressEvent<FileReader>) => unknown) | null = null;
  onabort: ((this: FileReader, ev: ProgressEvent<FileReader>) => unknown) | null = null;

  readAsArrayBuffer(blob: Blob): void {
    MockFileReader.handler(this, blob);
  }
}

function isBlobOrFileType(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => isBlobOrFileType(member, seen));
  }
  const symbolName = type.getSymbol()?.getName() ?? type.aliasSymbol?.getName();
  if (symbolName === 'Blob' || symbolName === 'File') return true;
  const baseTypes = type.getBaseTypes();
  return baseTypes ? baseTypes.some((base) => isBlobOrFileType(base, seen)) : false;
}

describe('readBlobAsArrayBuffer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(Blob.prototype, 'arrayBuffer', {
      value: originalBlobArrayBuffer,
      writable: true,
      configurable: true,
    });
  });

  it('uses native blob.arrayBuffer() when available for Blob, File, and empty Blob', async () => {
    const payload = new Uint8Array([0, 1, 2, 127, 255]);
    const blob = new Blob([payload]);
    const spy = vi.spyOn(blob, 'arrayBuffer');

    const result = await readBlobAsArrayBuffer(blob);
    expect(spy).toHaveBeenCalledOnce();
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result)]).toEqual([...payload]);

    const file = new File([payload], 'sample.bin', { type: 'application/octet-stream' });
    expect([...new Uint8Array(await readBlobAsArrayBuffer(file))]).toEqual([...payload]);

    const empty = new Blob([]);
    const emptyResult = await readBlobAsArrayBuffer(empty);
    expect(emptyResult).toBeInstanceOf(ArrayBuffer);
    expect(emptyResult.byteLength).toBe(0);
  });

  it('falls back to FileReader.readAsArrayBuffer when blob.arrayBuffer is undefined', async () => {
    const payload = new Uint8Array([10, 20, 30, 40]);
    const legacyBlob = makeLegacyBlob(payload);
    const readSpy = vi.fn();

    MockFileReader.handler = (reader, input) => {
      readSpy(input);
      reader.result = payload.slice().buffer;
      reader.onload?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    vi.stubGlobal('FileReader', MockFileReader);

    const result = await readBlobAsArrayBuffer(legacyBlob);
    expect(readSpy).toHaveBeenCalledExactlyOnceWith(legacyBlob);
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result)]).toEqual([...payload]);
  });

  it('falls back to FileReader when Blob.prototype.arrayBuffer is removed, including for empty blobs', async () => {
    const payload = new Uint8Array([7, 8, 9]);
    const empty = new Blob([]);
    const nonEmpty = new Blob([payload]);

    Object.defineProperty(Blob.prototype, 'arrayBuffer', {
      value: undefined,
      writable: true,
      configurable: true,
    });

    MockFileReader.handler = (reader, input) => {
      reader.result = input.size === 0 ? new ArrayBuffer(0) : payload.slice().buffer;
      reader.onload?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    vi.stubGlobal('FileReader', MockFileReader);

    expect([...new Uint8Array(await readBlobAsArrayBuffer(nonEmpty))]).toEqual([...payload]);
    const emptyBuffer = await readBlobAsArrayBuffer(empty);
    expect(emptyBuffer).toBeInstanceOf(ArrayBuffer);
    expect(emptyBuffer.byteLength).toBe(0);
  });

  it('rejects cleanly on FileReader error, abort, or non-ArrayBuffer result', async () => {
    vi.stubGlobal('FileReader', MockFileReader);
    const legacyBlob = makeLegacyBlob(new Uint8Array([1, 2, 3]));

    const domError = new DOMException('Disk read error', 'NotReadableError');
    MockFileReader.handler = (reader) => {
      reader.error = domError;
      reader.onerror?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    await expect(readBlobAsArrayBuffer(legacyBlob)).rejects.toBe(domError);

    MockFileReader.handler = (reader) => {
      reader.error = null;
      reader.onerror?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    await expect(readBlobAsArrayBuffer(legacyBlob)).rejects.toThrow('Failed to read Blob as ArrayBuffer');

    MockFileReader.handler = (reader) => {
      reader.error = null;
      reader.onabort?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    await expect(readBlobAsArrayBuffer(legacyBlob)).rejects.toThrow('Blob read aborted');

    MockFileReader.handler = (reader) => {
      reader.result = 'not-an-array-buffer';
      reader.onload?.call(reader as unknown as FileReader, {} as ProgressEvent<FileReader>);
    };
    await expect(readBlobAsArrayBuffer(legacyBlob)).rejects.toThrow(TypeError);
  });
});

describe('static regression check: no direct Blob/File .arrayBuffer() calls in src/', () => {
  it('blocks direct Blob or File .arrayBuffer() calls outside src/utils/blobArrayBuffer.ts', () => {
    const repoRoot = ts.sys.getCurrentDirectory().replace(/\\/g, '/').replace(/\/$/, '');
    const configPath = `${repoRoot}/tsconfig.json`;
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    expect(configFile.error).toBeUndefined();

    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, repoRoot);
    const productionFiles = parsed.fileNames.filter((fileName) => {
      const normalized = fileName.replace(/\\/g, '/');
      return !normalized.includes('/__tests__/') && !/\.test\.tsx?$/.test(normalized);
    });
    const program = ts.createProgram(productionFiles, parsed.options);
    const checker = program.getTypeChecker();

    const violations: string[] = [];
    let responseArrayBufferCalls = 0;

    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue;
      if (!sourceFile.text.includes('arrayBuffer')) continue;
      const normalized = sourceFile.fileName.replace(/\\/g, '/');
      const relativePath = normalized.startsWith(`${repoRoot}/`) ? normalized.slice(repoRoot.length + 1) : normalized;
      if (!relativePath.startsWith('src/')) continue;
      if (relativePath === 'src/utils/blobArrayBuffer.ts') continue;
      if (relativePath.includes('/__tests__/') || /\.test\.tsx?$/.test(relativePath)) continue;

      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'arrayBuffer'
        ) {
          const receiverType = checker.getTypeAtLocation(node.expression.expression);
          if (isBlobOrFileType(receiverType)) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            violations.push(`${relativePath}:${line + 1}`);
          } else {
            responseArrayBufferCalls += 1;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
    expect(responseArrayBufferCalls).toBeGreaterThan(0);
  }, 30_000);
});
