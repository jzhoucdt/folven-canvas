import { crc32 } from '../export/streamingPng';

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const validatedPngs = new WeakMap<Blob, Promise<void>>();

export function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function readPngSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 45 || !pngSignature.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Invalid selection PNG signature');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    throw new Error('Missing selection PNG header');
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!width || !height) throw new Error('Empty selection PNG');

  let imageData = false;
  for (let offset = pngSignature.length; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const crcOffset = offset + 8 + length;
    if (crcOffset + 4 > bytes.length || crc32(bytes.subarray(offset + 4, crcOffset)) !== view.getUint32(crcOffset)) {
      throw new Error('Corrupt selection PNG chunk');
    }
    if (type === 0x49444154 && length > 0) imageData = true; // IDAT
    if (type === 0x49454e44 && length === 0 && crcOffset + 4 === bytes.length && imageData) return { width, height }; // IEND
    offset = crcOffset + 4;
  }
  throw new Error('Incomplete selection PNG');
}

async function validatePixels(blob: Blob): Promise<void> {
  const { width, height } = readPngSize(new Uint8Array(await readBlobBytes(blob)));
  let bitmap: ImageBitmap | undefined;
  let url: string | undefined;
  const canvas = document.createElement('canvas');
  try {
    let image: CanvasImageSource;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      if (bitmap.width !== width || bitmap.height !== height) throw new Error('Invalid selection PNG dimensions');
      image = bitmap;
    } else {
      url = URL.createObjectURL(blob);
      const element = new Image();
      element.src = url;
      await element.decode();
      if (element.naturalWidth !== width || element.naturalHeight !== height) throw new Error('Invalid selection PNG dimensions');
      image = element;
    }
    // Read in strips to bound the size of each canvas readback.
    canvas.width = width;
    canvas.height = Math.min(128, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Unable to inspect selection PNG');
    for (let y = 0; y < height; y += canvas.height) {
      const rows = Math.min(canvas.height, height - y);
      context.clearRect(0, 0, width, rows);
      context.drawImage(image, 0, y, width, rows, 0, 0, width, rows);
      const pixels = context.getImageData(0, 0, width, rows).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] && (pixels[i] !== 255 || pixels[i + 1] !== 255 || pixels[i + 2] !== 255)) return;
      }
    }
    throw new Error('Blank selection PNG');
  } finally {
    bitmap?.close();
    if (url) URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function validateSelectionPng(blob: Blob, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!blob.size || blob.type !== 'image/png') throw new Error('Selection export is not a PNG');
  let validation = validatedPngs.get(blob);
  if (!validation) {
    validation = validatePixels(blob);
    validatedPngs.set(blob, validation);
  }
  await validation;
  signal?.throwIfAborted();
}
