/**
 * Protocol ceiling for a multipart blob part. Bounds client hashing, native
 * HTTP bridge buffers for direct uploads, and local loopback S3 bodies.
 */
export const MAX_MULTIPART_BLOB_PART_BYTES = 32 * 1024 * 1024;

/**
 * Protocol ceiling for one encrypted v2 blob object: 23-byte magic + 4-byte
 * header length + 64 KiB header + 10,000 chunks of (5 MiB plaintext + 16-byte
 * AES-GCM tag) = 52,429,025,563 bytes (~48.83 GiB).
 */
export const MAX_BLOB_ENCRYPTED_BYTES =
  23 + 4 + 64 * 1024 + 10_000 * (5 * 1024 * 1024 + 16);

/**
 * Parts a stage initiation may describe and receive upload sources for in its
 * own response: the SDK's upload concurrency, so every part it starts first
 * needs no separate authorization request. Later parts and retries authorize
 * one at a time, just before they are sent.
 */
export const MAX_INITIATE_PART_UPLOADS = 4;
