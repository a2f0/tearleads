import type { BlobBytes } from "../blobs/blobContracts";
import { MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES } from "./backupConstants";

function copyToBufferBytes(bytes: Uint8Array): BlobBytes {
  const copy: BlobBytes = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function concatChunks(
  chunks: ReadonlyArray<Uint8Array>,
  totalBytes: number,
): BlobBytes {
  const out: BlobBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function pumpTransformStream(input: {
  readonly bytes: Uint8Array;
  readonly maxOutputBytes?: number | undefined;
  readonly stream: CompressionStream | DecompressionStream;
}): Promise<BlobBytes> {
  const writer = input.stream.writable.getWriter();
  const reader = input.stream.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(copyToBufferBytes(input.bytes));
      await writer.close();
    } catch (error) {
      // If the reader aborted early (for example on a decompression-bomb limit),
      // let the reader's error surface rather than masking it.
      return error;
    }
    return null;
  })();

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (
        input.maxOutputBytes !== undefined &&
        totalBytes > input.maxOutputBytes
      ) {
        await reader.cancel("Decompressed backup chunk exceeds size limit.");
        throw new Error(
          `Decompressed backup chunk exceeds the ${input.maxOutputBytes}-byte limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const writeError = await writePromise;
  if (writeError !== null) {
    throw writeError;
  }

  return concatChunks(chunks, totalBytes);
}

export async function compressBackupBytes(
  bytes: Uint8Array,
): Promise<BlobBytes> {
  return pumpTransformStream({
    bytes,
    stream: new CompressionStream("gzip"),
  });
}

export async function decompressBackupBytes(
  bytes: Uint8Array,
  maxOutputBytes: number = MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES,
): Promise<BlobBytes> {
  try {
    return await pumpTransformStream({
      bytes,
      maxOutputBytes,
      stream: new DecompressionStream("gzip"),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("Decompressed backup chunk exceeds")
    ) {
      throw error;
    }
    throw new Error("Backup chunk could not be decompressed.", {
      cause: error,
    });
  }
}
