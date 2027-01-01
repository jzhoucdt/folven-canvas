declare module 'pako' {
  export interface DeflateOptions {
    level?: number;
    windowBits?: number;
    memLevel?: number;
    strategy?: number;
    chunkSize?: number;
    raw?: boolean;
  }

  export class Deflate {
    constructor(options?: DeflateOptions);
    err: number;
    msg: string;
    result?: Uint8Array;
    onData: (chunk: Uint8Array) => void;
    onEnd: (status: number) => void;
    push(data: Uint8Array, mode?: boolean | number): boolean;
  }

  export function inflate(input: Uint8Array): Uint8Array<ArrayBuffer>;
  export function ungzip(input: Uint8Array): Uint8Array<ArrayBuffer>;
}
