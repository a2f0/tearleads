import type { NativeBlobManager } from "./nativeBlobManager";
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
  ELECTROBUN_NATIVE_BLOB_WIPE_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_PATH,
  ELECTROBUN_NATIVE_BRIDGE_PREFIX,
  ELECTROBUN_NATIVE_KEYCHAIN_PATH,
  ELECTROBUN_NATIVE_SQLITE_PATH,
} from "./nativeBridgeProtocol";
import type { NativeKeychainManager } from "./nativeKeychainManager";
import type {
  NativeSqliteManager,
  NativeSqliteRpcRequest,
} from "./nativeSqliteManager";

export interface NativeBridgeHandlerDependencies {
  readonly authPolicy: NativeBridgeAuthPolicy;
  readonly blobManager: NativeBlobManager | null;
  readonly keychainManager: NativeKeychainManager | null;
  readonly sqliteManager: NativeSqliteManager | null;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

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

async function readJsonObject(req: Request): Promise<object | null> {
  try {
    const parsed: unknown = await req.json();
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
  const body = await readJsonObject(req);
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
  const bytes = new Uint8Array(await req.arrayBuffer());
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
    const chunk = new Uint8Array(await req.arrayBuffer());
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
      case ELECTROBUN_NATIVE_BLOB_WIPE_PATH:
        await blobManager.wipeAll();
        return emptyNoStore(204);
      default:
        return textNoStore("Not found", 404);
    }
  } catch (error) {
    return textNoStore(errorMessage(error), 400);
  }
}

async function handleKeychainRequest(
  req: Request,
  keychainManager: NativeKeychainManager | null,
): Promise<Response> {
  if (!keychainManager) {
    return jsonNoStore(
      { message: "Native OS keychain is unavailable.", ok: false },
      503,
    );
  }
  const body = await readJsonObject(req);
  if (!body) {
    return jsonNoStore(
      { message: "Invalid keychain payload.", ok: false },
      400,
    );
  }
  const op = readStringField(body, "op");
  try {
    if (op === "save-recovery") {
      const account = readStringField(body, "account");
      const passphrase = readStringField(body, "passphrase");
      if (!account || !passphrase) {
        return jsonNoStore(
          { message: "Missing recovery account or passphrase.", ok: false },
          400,
        );
      }
      const result = keychainManager.saveRecovery({ account, passphrase });
      return jsonNoStore({ ok: true, outcome: result.outcome }, 200);
    }
    if (op === "pick-recovery") {
      const result = keychainManager.pickRecovery();
      return jsonNoStore({ ok: true, passphrase: result.passphrase }, 200);
    }
    return jsonNoStore(
      { message: "Unsupported native keychain operation.", ok: false },
      400,
    );
  } catch (error) {
    return jsonNoStore({ message: errorMessage(error), ok: false }, 500);
  }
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

    if (pathname === ELECTROBUN_NATIVE_SQLITE_PATH) {
      return handleSqliteRequest(req, deps.sqliteManager);
    }
    if (pathname === ELECTROBUN_NATIVE_KEYCHAIN_PATH) {
      return handleKeychainRequest(req, deps.keychainManager);
    }
    return handleBlobRequest(pathname, req, deps.blobManager);
  };
}
