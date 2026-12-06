const MAX_GET_RANDOM_VALUES_BYTES = 65_536;

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += MAX_GET_RANDOM_VALUES_BYTES) {
    const end = Math.min(offset + MAX_GET_RANDOM_VALUES_BYTES, length);
    crypto.getRandomValues(out.subarray(offset, end));
  }
  return out;
}
