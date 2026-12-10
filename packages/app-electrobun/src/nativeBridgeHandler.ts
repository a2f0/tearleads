import {
  type NativeBlobManager,
  NativeBlobValidationError,
} from "./nativeBlobManager";
import {
  type NativeBridgeAuthPolicy,
  verifyNativeBridgeRequest,
} from "./nativeBridgeAuth";
import {
  ELECTROBUN_BLOB_KEY_HEADER,
  ELECTROBUN_BLOB_NAMESPACE_HEADER,
  ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER,
  ELECTROBUN_BLOB_UPLOAD_ID_HEADER,
  ELECTROBUN_NATIVE_BLOB_DELETE_PATH,
  ELECTROBUN_NATIVE_BLOB_READ_PATH,
  ELECTROBUN_NATIVE_BLOB_STAT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_PATH,
  ELECTROBUN_NATIVE_BRIDGE_PREFIX,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_SQLITE_PATH,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "./nativeBridgeProtocol";
import type {
  NativeEngineManager,
  NativeEngineRpcRequest,
} from "./nativeEngineManager";
import {
  handleNativeKeystoreRequest,
  isNativeKeystorePath,
} from "./nativeKeystoreBridge";
import type { NativeKeystoreManager } from "./nativeKeystoreManager";
import type {
  NativeSqliteManager,
  NativeSqliteRpcRequest,
} from "./nativeSqliteManager";

const MAX_BINARY_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_SQLITE_JSON_REQUEST_BYTES = 64 * 1024 * 1024;
// Bounds the outer HTTP JSON RPC envelope with headroom above
// MAX_ENGINE_WASM_REQUEST_JSON_BYTES (360 MiB) for JSON string escaping.
const MAX_ENGINE_JSON_REQUEST_BYTES = 368 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder();
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export interface NativeBridgeHandlerDependencies {
  readonly authPolicy: NativeBridgeAuthPolicy;
  readonly blobManager: NativeBlobManager | null;
  readonly engineManager?: NativeEngineManager | null | undefined;
  readonly keystoreManager?: NativeKeystoreManager | null | undefined;
  readonly sqliteManager: NativeSqliteManager | null;
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, { headers: NO_STORE_HEADERS, status });
}

function textNoStore(message: string, status: number): Response {
  return new Response(message, { headers: NO_STORE_HEADERS, status });
}

function emptyNoStore(status = 204): Response {
  return new Response(null, { headers: NO_STORE_HEADERS, status });
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

async function readBoundedBinaryBody(
  req: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError(
        `Request body exceeds ${maxBytes} bytes; use chunked streaming.`,
      );
    }
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new PayloadTooLargeError(
      `Request body exceeds ${maxBytes} bytes; use chunked streaming.`,
    );
  }
  return bytes;
}

async function readJsonObject(
  req: Request,
  maxBytes = MAX_BINARY_REQUEST_BYTES,
): Promise<object | null> {
  const bytes = await readBoundedBinaryBody(req, maxBytes);
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(bytes));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function decodeHeaderValue(req: Request, headerName: string): string | null {
  const raw = req.headers.get(headerName);
  if (!raw) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function readStringField(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readOptionalNumberField(
  body: object,
  field: string,
): number | undefined | null {
  const value = Reflect.get(body, field);
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

function parseSqliteRequest(body: object): NativeSqliteRpcRequest | null {
  const connectionId = readStringField(body, "connectionId");
  const method = readStringField(body, "method");
  if (!connectionId || !method) {
    return null;
  }
  switch (method) {
    case "ping":
    case "init":
    case "exec":
    case "close":
    case "prepareDelete":
    case "delete":
    case "wipeStorage":
      return {
        connectionId,
        method,
        params: Reflect.get(body, "params"),
      };
    default:
      return null;
  }
}

async function handleSqliteRequest(
  req: Request,
  sqliteManager: NativeSqliteManager | null,
): Promise<Response> {
  if (!sqliteManager) {
    return jsonNoStore(
      { message: "Native SQLite backend is unavailable.", ok: false },
      503,
    );
  }
  let body: object | null;
  try {
    body = await readJsonObject(req, MAX_SQLITE_JSON_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonNoStore({ message: error.message, ok: false }, 413);
    }
    throw error;
  }
  if (!body) {
    return jsonNoStore(
      { message: "Invalid SQLite RPC payload.", ok: false },
      400,
    );
  }
  const rpcRequest = parseSqliteRequest(body);
  if (!rpcRequest) {
    return jsonNoStore(
      {
        message: "SQLite RPC requires connectionId and valid method.",
        ok: false,
      },
      400,
    );
  }
  const result = await sqliteManager.handleRequest(rpcRequest);
  return jsonNoStore(result, 200);
}

function parseEngineRequest(body: object): NativeEngineRpcRequest | null {
  const connectionId = readStringField(body, "connectionId");
  const method = readStringField(body, "method");
  if (!connectionId || !method) {
    return null;
  }
  switch (method) {
    case "ping":
    case "open":
    case "call":
    case "close":
    case "delete":
    case "wipeStorage":
      return {
        connectionId,
        method,
        params: Reflect.get(body, "params"),
      };
    default:
      return null;
  }
}

async function handleEngineRequest(
  req: Request,
  engineManager: NativeEngineManager | null,
): Promise<Response> {
  if (!engineManager) {
    return jsonNoStore(
      { message: "Native Rust engine backend is unavailable.", ok: false },
      503,
    );
  }
  let body: object | null;
  try {
    body = await readJsonObject(req, MAX_ENGINE_JSON_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonNoStore({ message: error.message, ok: false }, 413);
    }
    throw error;
  }
  if (!body) {
    return jsonNoStore(
      { message: "Invalid native engine RPC payload.", ok: false },
      400,
    );
  }
  const rpcRequest = parseEngineRequest(body);
  if (!rpcRequest) {
    return jsonNoStore(
      {
        message: "Engine RPC requires connectionId and valid method.",
        ok: false,
      },
      400,
    );
  }
  const result = await engineManager.handleRequest(rpcRequest);
  return jsonNoStore(result, 200);
}

async function handleStorageWipe(
  engineManager: NativeEngineManager | null,
  sqliteManager: NativeSqliteManager | null,
  blobManager: NativeBlobManager | null,
  keystoreManager: NativeKeystoreManager | null,
): Promise<Response> {
  if (!engineManager && !sqliteManager && !blobManager && !keystoreManager) {
    return textNoStore("Native storage backend is unavailable.", 503);
  }
  try {
    if (engineManager) {
      await engineManager.wipeOwnStorage();
    }
    if (sqliteManager) {
      await sqliteManager.wipeOwnStorage();
    }
    await blobManager?.wipeAll();
    await keystoreManager?.wipeAll();
    return emptyNoStore(204);
  } catch (error) {
    return textNoStore(errorMessage(error), 500);
  }
}

async function handleBlobStatOrDelete(
  req: Request,
  blobManager: NativeBlobManager,
  isDelete: boolean,
): Promise<Response> {
  const body = await readJsonObject(req);
  if (!body) {
    return textNoStore("Invalid blob request payload", 400);
  }
  const namespace = readStringField(body, "namespace");
  const storageKey = readStringField(body, "storageKey");
  if (!namespace || !storageKey) {
    return textNoStore("Missing blob namespace or storageKey", 400);
  }
  if (isDelete) {
    await blobManager.deleteBytes(namespace, storageKey);
    return emptyNoStore(204);
  }
  const stat = await blobManager.stat(namespace, storageKey);
  return jsonNoStore(stat, 200);
}

async function handleBlobRead(
  req: Request,
  blobManager: NativeBlobManager,
): Promise<Response> {
  const body = await readJsonObject(req);
  if (!body) {
    return textNoStore("Invalid blob read payload", 400);
  }
  const namespace = readStringField(body, "namespace");
  const storageKey = readStringField(body, "storageKey");
  const offset = readOptionalNumberField(body, "offset");
  const byteLength = readOptionalNumberField(body, "byteLength");
  if (!namespace || !storageKey || offset === null || byteLength === null) {
    return textNoStore("Invalid blob read parameters", 400);
  }
  const result = await blobManager.readRange(
    namespace,
    storageKey,
    offset,
    byteLength,
  );
  if (!result) {
    return emptyNoStore(204);
  }
  return new Response(result.bytes, {
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "application/octet-stream",
      [ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER]: String(result.totalByteLength),
    },
    status: 200,
  });
}

async function handleBlobSingleWrite(
  req: Request,
  blobManager: NativeBlobManager,
): Promise<Response> {
  const namespace = decodeHeaderValue(req, ELECTROBUN_BLOB_NAMESPACE_HEADER);
  const storageKey = decodeHeaderValue(req, ELECTROBUN_BLOB_KEY_HEADER);
  if (!namespace || !storageKey) {
    return textNoStore("Missing blob write headers", 400);
  }
  const bytes = await readBoundedBinaryBody(req, MAX_BINARY_REQUEST_BYTES);
  await blobManager.writeBytes(namespace, storageKey, bytes);
  return emptyNoStore(204);
}

async function handleBlobStreamingWrite(
  pathname: string,
  req: Request,
  blobManager: NativeBlobManager,
): Promise<Response> {
  if (pathname === ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH) {
    const body = await readJsonObject(req);
    const namespace = body ? readStringField(body, "namespace") : null;
    const storageKey = body ? readStringField(body, "storageKey") : null;
    if (!namespace || !storageKey) {
      return textNoStore("Missing blob upload namespace or storageKey", 400);
    }
    const uploadId = await blobManager.beginWrite(namespace, storageKey);
    return jsonNoStore({ uploadId }, 200);
  }

  if (pathname === ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH) {
    const uploadId = req.headers.get(ELECTROBUN_BLOB_UPLOAD_ID_HEADER);
    if (!uploadId) {
      return textNoStore("Missing blob upload id", 400);
    }
    const chunk = await readBoundedBinaryBody(req, MAX_BINARY_REQUEST_BYTES);
    await blobManager.appendChunk(uploadId, chunk);
    return emptyNoStore(204);
  }

  const body = await readJsonObject(req);
  const uploadId = body ? readStringField(body, "uploadId") : null;
  if (!uploadId) {
    return textNoStore("Missing blob uploadId", 400);
  }
  if (pathname === ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH) {
    await blobManager.commitWrite(uploadId);
  } else {
    await blobManager.abortWrite(uploadId);
  }
  return emptyNoStore(204);
}

function classifyBlobErrorStatus(error: unknown): number {
  if (error instanceof PayloadTooLargeError) {
    return 413;
  }
  if (error instanceof NativeBlobValidationError) {
    return 400;
  }
  return 500;
}

async function handleBlobRequest(
  pathname: string,
  req: Request,
  blobManager: NativeBlobManager | null,
): Promise<Response> {
  if (!blobManager) {
    return textNoStore("Native blob backend is unavailable.", 503);
  }
  try {
    switch (pathname) {
      case ELECTROBUN_NATIVE_BLOB_STAT_PATH:
        return await handleBlobStatOrDelete(req, blobManager, false);
      case ELECTROBUN_NATIVE_BLOB_DELETE_PATH:
        return await handleBlobStatOrDelete(req, blobManager, true);
      case ELECTROBUN_NATIVE_BLOB_READ_PATH:
        return await handleBlobRead(req, blobManager);
      case ELECTROBUN_NATIVE_BLOB_WRITE_PATH:
        return await handleBlobSingleWrite(req, blobManager);
      case ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH:
      case ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH:
      case ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH:
      case ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH:
        return await handleBlobStreamingWrite(pathname, req, blobManager);
      default:
        return textNoStore("Not found", 404);
    }
  } catch (error) {
    return textNoStore(errorMessage(error), classifyBlobErrorStatus(error));
  }
}

function dispatchNativeBridgeRoute(
  pathname: string,
  req: Request,
  deps: NativeBridgeHandlerDependencies,
): Promise<Response> {
  if (pathname === ELECTROBUN_NATIVE_ENGINE_PATH) {
    return handleEngineRequest(req, deps.engineManager ?? null);
  }
  if (pathname === ELECTROBUN_NATIVE_SQLITE_PATH) {
    return handleSqliteRequest(req, deps.sqliteManager);
  }
  if (isNativeKeystorePath(pathname)) {
    return handleNativeKeystoreRequest(
      pathname,
      req,
      deps.keystoreManager ?? null,
    );
  }
  if (pathname === ELECTROBUN_NATIVE_STORAGE_WIPE_PATH) {
    return handleStorageWipe(
      deps.engineManager ?? null,
      deps.sqliteManager,
      deps.blobManager,
      deps.keystoreManager ?? null,
    );
  }
  return handleBlobRequest(pathname, req, deps.blobManager);
}

export function createNativeBridgeHandler(
  deps: NativeBridgeHandlerDependencies,
): (req: Request) => Promise<Response | null> {
  return async (req: Request): Promise<Response | null> => {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith(ELECTROBUN_NATIVE_BRIDGE_PREFIX)) {
      return null;
    }

    const auth = verifyNativeBridgeRequest(req, deps.authPolicy);
    if (!auth.ok) {
      return textNoStore(auth.message, auth.status);
    }

    return dispatchNativeBridgeRoute(pathname, req, deps);
  };
}
