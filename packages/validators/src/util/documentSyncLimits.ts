import { MAX_CONTAINER_PATH_LENGTH } from "./containerLimits";

export const MAX_DOCUMENT_SYNC_REQUEST_BYTES = 16 * 1024 * 1024;

// A response page holds up to 32 MiB of updates plus a 16 MiB envelope for
// signed metadata and historical key bundles: every write route bounds one
// update to MAX_DOCUMENT_SYNC_REQUEST_BYTES (16 MiB), so any accepted update
// fits the 32 MiB update share with margin while the page and its JSON copy
// (2 x 48 MiB) still fit the 128 MB Workers isolate.
export const MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES = 48 * 1024 * 1024;
export const MAX_DOCUMENT_SYNC_RESPONSE_ENVELOPE_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES =
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES -
  MAX_DOCUMENT_SYNC_RESPONSE_ENVELOPE_BYTES;
export const MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES = 64;
export const MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH = 512;

export const MAX_DOCUMENT_SYNC_OUTGOING_UPDATES = 64;
// Individual updates may use the request's remaining budget. The SDK applies
// the exact serialized-byte ceiling after encryption and trims the batch; a
// smaller estimate here would permanently strand an otherwise valid update.
export const MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS = 64;
// Derive the aggregate ceiling from the structural limits so every valid link
// set remains syncable after later container moves deepen its paths. This is
// still a finite verification bound; the serialized request has a separate
// 16 MiB ceiling.
export const MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS =
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS * MAX_CONTAINER_PATH_LENGTH;
// A signed write header names the device that signed it. The SDK's is its
// signing key's fingerprint under a short prefix, 76 characters; the bound
// keeps a header's size to its citations, which the bound above holds.
export const MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH = 128;
// Flag-day product maximum for every document content-key bundle. Create/link
// request validation and the client link preflight keep a greenfield database
// from ever producing a document that cannot fit this sync contract.
export const MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS = 64;
