import { encodeFrame, FRAME_HEADER_BYTES, recoverFrameLog, sameBytes } from './storage-adapter-chaos.mjs';

const FILE_NAME = 'phase0-chunk.fchk';
const HANDLE_BUSY = new Set(['NoModificationAllowedError', 'InvalidStateError']);
let liveHandle;

function payloadForFrame(index) {
  const bytes = Uint8Array.from({ length: 61 + (index % 17) }, (_, offset) => (index * 31 + offset * 17) & 255);
  new DataView(bytes.buffer).setUint32(0, index, true);
  return bytes;
}

function writeAndFlush(handle, bytes, at) {
  if (handle.write(bytes, { at }) !== bytes.byteLength) throw new Error('Short OPFS write');
  handle.flush();
}

function syncFileStore(handle) {
  return {
    size: () => handle.getSize(),
    readRange(_key, offset, len) {
      const bytes = new Uint8Array(len);
      return bytes.subarray(0, handle.read(bytes, { at: offset }));
    },
    truncate(_key, size) {
      handle.truncate(size);
      handle.flush();
    },
  };
}

async function acquireHandle(file, timeoutMs) {
  const start = performance.now();
  const deadline = start + timeoutMs;
  let retryCount = 0;
  for (;;) {
    try {
      const handle = await file.createSyncAccessHandle();
      return { handle, acquisitionMs: performance.now() - start, retryCount };
    } catch (error) {
      if (!HANDLE_BUSY.has(error.name) || performance.now() >= deadline) throw error;
      retryCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function prepare(count, timeoutMs) {
  const directory = await navigator.storage.getDirectory();
  const file = await directory.getFileHandle(FILE_NAME, { create: true });
  const { handle } = await acquireHandle(file, timeoutMs);
  liveHandle = handle;
  if (liveHandle.getSize() !== 0) throw new Error('Chaos profile already contains log bytes');

  let committedBytes = 0;
  for (let index = 0; index < count; index += 1) {
    const frame = encodeFrame(payloadForFrame(index));
    writeAndFlush(liveHandle, frame, committedBytes);
    committedBytes += frame.byteLength;
  }
  const inFlightFrame = encodeFrame(payloadForFrame(count));
  const tail = inFlightFrame.subarray(0, FRAME_HEADER_BYTES + 7);
  // Flush the partial frame so the next browser must detect and truncate the tail.
  // The sync handle stays open and the frame remains incomplete until the OS kills the process.
  writeAndFlush(liveHandle, tail, committedBytes);
  return {
    handleOpen: true,
    inFlight: true,
    committedFrames: count,
    committedBytes,
    trailingBytes: liveHandle.getSize() - committedBytes,
  };
}

async function recover(count, timeoutMs) {
  const directory = await navigator.storage.getDirectory();
  const file = await directory.getFileHandle(FILE_NAME);
  const { handle, acquisitionMs, retryCount } = await acquireHandle(file, timeoutMs);
  try {
    const store = syncFileStore(handle);
    const recovered = await recoverFrameLog(store, FILE_NAME, (payload, index) => {
      if (!sameBytes(payload, payloadForFrame(index))) throw new Error(`Committed frame ${index} differs`);
    });
    if (recovered.committedFrames !== count) throw new Error('Committed frame count differs after hard kill');
    if (handle.getSize() !== recovered.validBytes) throw new Error('Torn tail remained after truncation');

    const frame = encodeFrame(payloadForFrame(count));
    writeAndFlush(handle, frame, recovered.validBytes);
    const roundTrip = store.readRange(FILE_NAME, recovered.validBytes, frame.byteLength);
    if (!sameBytes(frame, roundTrip)) throw new Error('Post-recovery frame differs after readback');
    return {
      handleAcquired: true,
      acquisitionMs,
      retryCount,
      ...recovered,
      committedFramesIntact: true,
      postRecoveryFramesWritten: 1,
      postRecoveryRoundTrip: true,
    };
  } finally {
    handle.close();
  }
}

self.onmessage = async ({ data: { stage, count, timeoutMs } }) => {
  try {
    const result = await (stage === 'prepare' ? prepare(count, timeoutMs) : recover(count, timeoutMs));
    self.postMessage({ result });
  } catch (error) {
    liveHandle?.close();
    self.postMessage({ error: `${error.name}: ${error.message}` });
  }
};
