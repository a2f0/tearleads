/**
 * Retired WebView OPFS SQLite and Rust-engine WASM fallback assets that must
 * never be bundled or served in Electrobun desktop packages now that macOS,
 * Linux, and Windows all run unconditionally on `libtearleads_native`.
 */
export const RETIRED_WEBVIEW_FALLBACK_ASSETS = [
  "engine-worker.js",
  "worker.js",
  "sqlite3.wasm",
  "sqlite3-licenses.md",
  "tearleads_engine_wasm.wasm",
] as const;
