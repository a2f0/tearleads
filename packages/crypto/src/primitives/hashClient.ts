import {
  createHashServiceClient,
  type HashServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

const hashClient: HashServiceClient =
  createHashServiceClient(defaultCoreTransport);

/**
 * The most input one RPC carries. A request is copied into the core's linear
 * memory, which never shrinks, so larger input crosses in slices and the
 * SHA-256 state between slices travels with the caller.
 */
const RPC_SLICE_BYTES = 256 * 1024;

/**
 * A SHA-256 stream's state between calls. A stream that has absorbed nothing
 * is `SHA256_STREAM_START`. The core keeps no state of its own.
 */
type Sha256StreamState = Uint8Array;

export const SHA256_STREAM_START: Sha256StreamState = new Uint8Array(0);

/**
 * Absorbs all of `data` into the stream and returns its next state. `state` is
 * left as it was: a state is a value, and the caller that owns it wipes it.
 */
export function absorbSha256(
  state: Sha256StreamState,
  data: Uint8Array,
): Sha256StreamState {
  let next = state;
  for (let offset = 0; offset < data.byteLength; offset += RPC_SLICE_BYTES) {
    const previous = next;
    try {
      next = hashClient.sha256StreamUpdate({
        state: previous,
        data: data.subarray(offset, offset + RPC_SLICE_BYTES),
      }).state;
    } finally {
      if (previous !== state) previous.fill(0);
    }
  }
  return next;
}

/** The digest of everything the stream absorbed, followed by `data`. */
export function finishSha256(
  state: Sha256StreamState,
  data: Uint8Array,
): Uint8Array {
  const lastSliceStart =
    Math.floor(Math.max(0, data.byteLength - 1) / RPC_SLICE_BYTES) *
    RPC_SLICE_BYTES;
  const before = absorbSha256(state, data.subarray(0, lastSliceStart));
  try {
    return hashClient.sha256StreamFinalize({
      state: before,
      data: data.subarray(lastSliceStart),
    }).digest;
  } finally {
    if (before !== state) before.fill(0);
  }
}

/**
 * The SHA-256 digest of `data`. Inputs larger than `RPC_SLICE_BYTES` (256 KiB)
 * use streaming SHA-256, which is excluded from the slim `page-only` WASM
 * build; browser page callers hashing arbitrary-size payloads should use
 * WebCrypto `toFingerprint` instead.
 */
export function sha256(data: Uint8Array): Uint8Array {
  return data.byteLength <= RPC_SLICE_BYTES
    ? hashClient.sha256({ data }).digest
    : finishSha256(SHA256_STREAM_START, data);
}

/** The 32-byte HMAC-SHA256 tag of `data` under `key`. */
export function hmacSha256Tag(key: Uint8Array, data: Uint8Array): Uint8Array {
  return hashClient.hmacSha256({ key, data }).tag;
}

/**
 * HKDF-SHA256 (RFC 5869): `length` bytes derived from `ikm`. The caller owns
 * the returned key and zeroes it when done.
 */
export function hkdfSha256Key(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Uint8Array {
  return hashClient.hkdfSha256({ ikm, salt, info, length }).okm;
}
