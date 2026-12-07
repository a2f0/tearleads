import { absorbSha256, finishSha256, SHA256_STREAM_START } from "./hashClient";

export interface IncrementalSha256 {
  digest(): Uint8Array<ArrayBuffer>;
  update(bytes: Uint8Array): void;
}

/** Updates smaller than this are gathered so several cross to the core in one call. */
const GATHER_BYTES = 16 * 1024;

/**
 * Incremental SHA-256 for streams that cannot be materialized as one buffer.
 *
 * The digest is computed by the Rust core, which holds nothing between calls:
 * the hash state lives here and travels with each call. Small updates are
 * copied and gathered; an update that does not fit is hashed at once, so a
 * large stream is never buffered and `update` never keeps a caller's buffer.
 */
export function createIncrementalSha256(): IncrementalSha256 {
  let state = SHA256_STREAM_START;
  let gathered = new Uint8Array(256);
  let gatheredLength = 0;
  let finalized = false;

  const absorb = (bytes: Uint8Array): void => {
    const previous = state;
    state = absorbSha256(previous, bytes);
    if (state !== previous) previous.fill(0);
  };

  return {
    digest() {
      if (finalized) {
        throw new Error("Incremental SHA-256 has already been finalized");
      }
      finalized = true;
      try {
        return new Uint8Array(
          finishSha256(state, gathered.subarray(0, gatheredLength)),
        );
      } finally {
        gathered.fill(0);
        state.fill(0);
        state = SHA256_STREAM_START;
      }
    },
    update(bytes) {
      if (finalized) {
        throw new Error("Incremental SHA-256 has already been finalized");
      }
      if (gatheredLength + bytes.byteLength > GATHER_BYTES) {
        absorb(gathered.subarray(0, gatheredLength));
        gatheredLength = 0;
        if (bytes.byteLength > GATHER_BYTES) {
          absorb(bytes);
          return;
        }
      }
      const length = gatheredLength + bytes.byteLength;
      if (length > gathered.byteLength) {
        const grown = new Uint8Array(
          Math.min(GATHER_BYTES, Math.max(length, gathered.byteLength * 2)),
        );
        grown.set(gathered.subarray(0, gatheredLength));
        gathered.fill(0);
        gathered = grown;
      }
      gathered.set(bytes, gatheredLength);
      gatheredLength = length;
    },
  };
}
