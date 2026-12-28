// Contract for the renderer -> Bun "save file" bridge. Electrobun's renderer is
// a WKWebView served over a local Bun HTTP server (see src/bun/index.ts), so the
// download action posts the file's bytes to this endpoint on the same origin and
// the Bun main process writes them to the user's Downloads folder. Kept in one
// module both build targets import so the path and header can't drift.

export const ELECTROBUN_SAVE_FILE_PATH = "/__electrobun/save-file";

// The file name travels in a header (URL-encoded) so the request body stays the
// raw file bytes, written as-is with no JSON/base64 envelope.
export const ELECTROBUN_FILE_NAME_HEADER = "x-electrobun-file-name";

// Chunked streaming downloads (for `.tbu` local backups and large files) run
// over the authenticated native bridge so chunks write incrementally to a
// `.part` file in ~/Downloads before an atomic non-overwriting commit.
const SAVE_FILE_STREAM_PREFIX = "/__electrobun/native/save-file/stream";
export const ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER =
  "x-electrobun-save-file-stream-id";
export const ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS = {
  abort: `${SAVE_FILE_STREAM_PREFIX}/abort`,
  begin: `${SAVE_FILE_STREAM_PREFIX}/begin`,
  chunk: `${SAVE_FILE_STREAM_PREFIX}/chunk`,
  finish: `${SAVE_FILE_STREAM_PREFIX}/finish`,
} as const;
