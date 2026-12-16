import type { BlobBytes } from "../blobs/blobContracts";

export function copyToArrayBufferBytes(bytes: Uint8Array): BlobBytes {
  const copy: BlobBytes = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
