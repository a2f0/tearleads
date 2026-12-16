/**
 * Binary format constants for Tearleads local backups (.tbu).
 *
 * v19 replaces the single-string JSON `.tlbackup.json` format (v18) with a
 * streamed, chunked binary container (`.tbu`) carrying a fixed 56-byte header,
 * gzip-compressed manifest/schema/table-row chunks, raw 5 MiB attachment blob
 * part chunks, an authenticated end-of-stream commitment chunk, PBKDF2-SHA-256
 * (600,000 iterations), and per-chunk AES-256-GCM authenticated over the file
 * header and chunk header as AAD.
 *
 * Pre-v19 backups are strictly refused without legacy conversion.
 */
export const BACKUP_FORMAT_VERSION = 19;

export const BACKUP_MIME_TYPE = "application/octet-stream";

/** Fixed 56-byte binary header layout (encoded/validated in `tearleads-client`). */
export const BACKUP_HEADER_SIZE = 56;
