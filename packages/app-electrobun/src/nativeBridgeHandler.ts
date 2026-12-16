import {
  type NativeBridgeAuthPolicy,
  verifyNativeBridgeRequest,
} from "./nativeBridgeAuth";
import {
  ELECTROBUN_NATIVE_BRIDGE_PREFIX,
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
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

// Upper bound for the Electrobun Bun HTTP server's `maxRequestBodySize`,
// giving headroom above MAX_ENGINE_PROTO_REQUEST_BYTES (360 MiB) for binary
// Protobuf engine payloads on `/engine/proto`.
export const MAX_ELECTROBUN_BRIDGE_REQUEST_BYTES = 368 * 1024 * 1024;
// Tight cap for the JSON lifecycle endpoint (`ping`, `open`, `close`, `delete`,
// `wipeStorage`), which no longer carries document, blob, or backup payloads.
const MAX_ENGINE_JSON_REQUEST_BYTES = 64 * 1024;
// Matches MAX_ENGINE_WASM_REQUEST_BYTES (360 MiB) for raw binary Protobuf
// RpcRequest payloads sent to tearleads_native_engine_proto_call.
const MAX_ENGINE_PROTO_REQUEST_BYTES = 360 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder();
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export interface NativeBridgeHandlerDependencies {
  readonly authPolicy: NativeBridgeAuthPolicy;
  readonly engineManager: NativeEngineManager | null;
  readonly keystoreManager?: NativeKeystoreManager | null | undefined;
  readonly onStorageWipe?: (() => Promise<void>) | undefined;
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
      throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
    }
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
  }
  return bytes;
}

async function readJsonObject(
  req: Request,
  maxBytes: number,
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

function readStringField(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" && value.length > 0 ? value : null;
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

async function handleEngineProtoRequest(
  req: Request,
  engineManager: NativeEngineManager | null,
): Promise<Response> {
  if (!engineManager) {
    return textNoStore("Native Rust engine backend is unavailable.", 503);
  }
  const connectionId =
    req.headers.get(ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER)?.trim() ?? "";
  if (connectionId.length === 0) {
    return textNoStore(
      `Engine proto RPC requires ${ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER} header.`,
      400,
    );
  }
  let requestBytes: Uint8Array;
  try {
    requestBytes = await readBoundedBinaryBody(
      req,
      MAX_ENGINE_PROTO_REQUEST_BYTES,
    );
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return textNoStore(error.message, 413);
    }
    throw error;
  }
  try {
    const result = await engineManager.handleProtoCall(
      connectionId,
      requestBytes,
    );
    if (!result.ok) {
      return textNoStore(result.message, result.status);
    }
    // Hand the owned ArrayBuffer directly to Response to avoid doubling memory
    // on large backup archives (takeNativeOutputBytes returns an owned buffer).
    const responseBody: BodyInit =
      result.responseBytes.buffer instanceof ArrayBuffer &&
      result.responseBytes.byteOffset === 0 &&
      result.responseBytes.byteLength === result.responseBytes.buffer.byteLength
        ? result.responseBytes.buffer
        : new Uint8Array(result.responseBytes);
    return new Response(responseBody, {
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/octet-stream",
      },
      status: 200,
    });
  } finally {
    requestBytes.fill(0);
  }
}

async function handleStorageWipe(
  deps: NativeBridgeHandlerDependencies,
): Promise<Response> {
  const { engineManager, keystoreManager } = deps;
  if (!engineManager && !keystoreManager) {
    return textNoStore("Native storage backend is unavailable.", 503);
  }
  try {
    await engineManager?.wipeOwnStorage();
    await keystoreManager?.wipeAll();
    await deps.onStorageWipe?.();
    return emptyNoStore(204);
  } catch (error) {
    return textNoStore(errorMessage(error), 500);
  }
}

function dispatchNativeBridgeRoute(
  pathname: string,
  req: Request,
  deps: NativeBridgeHandlerDependencies,
): Promise<Response> {
  if (pathname === ELECTROBUN_NATIVE_ENGINE_PATH) {
    return handleEngineRequest(req, deps.engineManager);
  }
  if (pathname === ELECTROBUN_NATIVE_ENGINE_PROTO_PATH) {
    return handleEngineProtoRequest(req, deps.engineManager);
  }
  if (isNativeKeystorePath(pathname)) {
    return handleNativeKeystoreRequest(
      pathname,
      req,
      deps.keystoreManager ?? null,
    );
  }
  if (pathname === ELECTROBUN_NATIVE_STORAGE_WIPE_PATH) {
    return handleStorageWipe(deps);
  }
  return Promise.resolve(textNoStore("Not found", 404));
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
