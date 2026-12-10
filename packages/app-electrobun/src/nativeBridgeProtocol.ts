export const ELECTROBUN_NATIVE_BRIDGE_META_NAME = "tearleads-electrobun-bridge";
export const ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER =
  "x-electrobun-bridge-token";
export const ELECTROBUN_NATIVE_BRIDGE_PREFIX = "/__electrobun/native/";

export const ELECTROBUN_NATIVE_SQLITE_PATH = "/__electrobun/native/sqlite";
export const ELECTROBUN_NATIVE_BLOB_STAT_PATH =
  "/__electrobun/native/blobs/stat";
export const ELECTROBUN_NATIVE_BLOB_READ_PATH =
  "/__electrobun/native/blobs/read";
export const ELECTROBUN_NATIVE_BLOB_WRITE_PATH =
  "/__electrobun/native/blobs/write";
export const ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH =
  "/__electrobun/native/blobs/write-begin";
export const ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH =
  "/__electrobun/native/blobs/write-chunk";
export const ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH =
  "/__electrobun/native/blobs/write-commit";
export const ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH =
  "/__electrobun/native/blobs/write-abort";
export const ELECTROBUN_NATIVE_BLOB_DELETE_PATH =
  "/__electrobun/native/blobs/delete";
export const ELECTROBUN_NATIVE_BLOB_WIPE_PATH =
  "/__electrobun/native/blobs/wipe";
export const ELECTROBUN_NATIVE_KEYCHAIN_PATH = "/__electrobun/native/keychain";

export const ELECTROBUN_BLOB_NAMESPACE_HEADER = "x-electrobun-blob-namespace";
export const ELECTROBUN_BLOB_KEY_HEADER = "x-electrobun-blob-key";
export const ELECTROBUN_BLOB_UPLOAD_ID_HEADER = "x-electrobun-blob-upload-id";
export const ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER =
  "x-electrobun-blob-total-length";

export interface ElectrobunNativeBridgeConfig {
  readonly nativeKeychain: boolean;
  readonly nativeStorage: boolean;
  readonly token: string;
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeNativeBridgeConfigMeta(
  config: ElectrobunNativeBridgeConfig,
): string {
  const payload = escapeHtmlAttribute(JSON.stringify(config));
  return `<meta name="${ELECTROBUN_NATIVE_BRIDGE_META_NAME}" content="${payload}" />`;
}

export function injectNativeBridgeConfigIntoHtml(
  html: string,
  config: ElectrobunNativeBridgeConfig,
): string {
  const metaTag = serializeNativeBridgeConfigMeta(config);
  const headCloseIndex = html.search(/<\/head>/iu);
  if (headCloseIndex === -1) {
    return `${metaTag}\n${html}`;
  }
  return `${html.slice(0, headCloseIndex)}  ${metaTag}\n  ${html.slice(headCloseIndex)}`;
}

export function parseNativeBridgeConfig(
  raw: string | null | undefined,
): ElectrobunNativeBridgeConfig | null {
  if (!raw) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const token = Reflect.get(parsed, "token");
  const nativeStorage = Reflect.get(parsed, "nativeStorage");
  const nativeKeychain = Reflect.get(parsed, "nativeKeychain");
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    typeof nativeStorage !== "boolean" ||
    typeof nativeKeychain !== "boolean"
  ) {
    return null;
  }
  return {
    nativeKeychain,
    nativeStorage,
    token,
  };
}
