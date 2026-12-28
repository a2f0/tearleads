import {
  type NativeBridgeAuthPolicy,
  verifyNativeBridgeRequest,
} from "./nativeBridgeAuth";
import {
  emptyNoStore,
  errorMessage,
  jsonNoStore,
  NO_STORE_HEADERS,
  PayloadTooLargeError,
  readBoundedBinaryBody,
  readBoundedJsonObject,
  readRequiredString,
  textNoStore,
} from "./nativeBridgeHttp";
import {
  ELECTROBUN_NATIVE_BRIDGE_PREFIX,
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "./nativeBridgeProtocol";
import type {
  NativeEngineManager,
  NativeEngineRpcRequest,
} from "./nativeEngineManager";
import { parseEngineEventsPollParams } from "./nativeEngineParams";
import {
  handleNativeKeystoreRequest,
  isNativeKeystorePath,
} from "./nativeKeystoreBridge";
import type { NativeKeystoreManager } from "./nativeKeystoreManager";
import {
  handleNativeManifestRequest,
  isNativeManifestPath,
} from "./nativeManifestBridge";
import type { NativeManifestManager } from "./nativeManifestManager";
import {
  handleNativeSaveFileStreamRequest,
  isNativeSaveFileStreamPath,
} from "./saveFileStreamBridge";
import type { SaveFileStreamManager } from "./saveFileStreamManager";

// Upper bound for the Electrobun Bun HTTP server's `maxRequestBodySize`,
// giving headroom above MAX_ENGINE_PROTO_REQUEST_BYTES (360 MiB) for binary
// Protobuf engine payloads on `/engine/proto`.
const MAX_ELECTROBUN_BRIDGE_REQUEST_BYTES = 368 * 1024 * 1024;
/**
 * Upper bound (in seconds) for Bun's `serve({ idleTimeout })` on the loopback
 * bridge server. Must stay strictly above `MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS`
 * (15 s) so parked native-sync long-poll requests are never dropped at Bun's
 * 10 s default before responding.
 */
export const ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS = 30;
/** Shared `Bun.serve` limits applied by the Electrobun main-process server. */
export const ELECTROBUN_APP_SERVER_DEFAULTS = {
  idleTimeout: ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS,
  maxRequestBodySize: MAX_ELECTROBUN_BRIDGE_REQUEST_BYTES,
} as const;
// Tight cap for the JSON lifecycle endpoint (`ping`, `open`, `close`, `delete`,
// `wipeStorage`), which no longer carries document, blob, or backup payloads.
const MAX_ENGINE_JSON_REQUEST_BYTES = 64 * 1024;
// Matches MAX_ENGINE_WASM_REQUEST_BYTES (360 MiB) for raw binary Protobuf
// RpcRequest payloads sent to tearleads_native_engine_proto_call.
const MAX_ENGINE_PROTO_REQUEST_BYTES = 360 * 1024 * 1024;

export interface NativeBridgeHandlerDependencies {
  readonly authPolicy: NativeBridgeAuthPolicy;
  readonly engineManager: NativeEngineManager | null;
  readonly keystoreManager?: NativeKeystoreManager | null | undefined;
  readonly manifestManager?: NativeManifestManager | null | undefined;
  readonly onStorageWipe?: (() => Promise<void>) | undefined;
  readonly saveFileStreamManager?: SaveFileStreamManager | null | undefined;
}

function parseEngineRequest(body: object): NativeEngineRpcRequest | null {
  const connectionId = readRequiredString(body, "connectionId");
  const method = readRequiredString(body, "method");
  if (!connectionId || !method) {
    return null;
  }
  switch (method) {
    case "ping":
    case "open":
    case "enableNativeSync":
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
  const body = await readBoundedJsonObject(req, MAX_ENGINE_JSON_REQUEST_BYTES);
  if (body === "too-large") {
    return jsonNoStore(
      {
        message: `Request body exceeds ${MAX_ENGINE_JSON_REQUEST_BYTES} bytes.`,
        ok: false,
      },
      413,
    );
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

function requireEngineConnection(
  req: Request,
  engineManager: NativeEngineManager | null,
  label: string,
):
  | {
      readonly connectionId: string;
      readonly engineManager: NativeEngineManager;
      readonly ok: true;
    }
  | { readonly ok: false; readonly response: Response } {
  if (!engineManager) {
    return {
      ok: false,
      response: textNoStore("Native Rust engine backend is unavailable.", 503),
    };
  }
  const connectionId =
    req.headers.get(ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER)?.trim() ?? "";
  if (connectionId.length === 0) {
    return {
      ok: false,
      response: textNoStore(
        `Engine ${label} RPC requires ${ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER} header.`,
        400,
      ),
    };
  }
  return { connectionId, engineManager, ok: true };
}

async function handleEngineProtoRequest(
  req: Request,
  engineManager: NativeEngineManager | null,
): Promise<Response> {
  const checked = requireEngineConnection(req, engineManager, "proto");
  if (!checked.ok) {
    return checked.response;
  }
  const { connectionId, engineManager: manager } = checked;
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
    const result = await manager.handleProtoCall(connectionId, requestBytes);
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

async function handleEngineEventsRequest(
  req: Request,
  engineManager: NativeEngineManager | null,
): Promise<Response> {
  if (req.method !== "POST") {
    return textNoStore("Method not allowed", 405);
  }
  const checked = requireEngineConnection(req, engineManager, "events");
  if (!checked.ok) {
    return checked.response;
  }
  const body = await readBoundedJsonObject(req, MAX_ENGINE_JSON_REQUEST_BYTES);
  if (body === "too-large") {
    return textNoStore(
      `Request body exceeds ${MAX_ENGINE_JSON_REQUEST_BYTES} bytes.`,
      413,
    );
  }
  if (!body) {
    return textNoStore("Invalid native engine events payload.", 400);
  }
  const params = parseEngineEventsPollParams(body);
  if (!params) {
    return textNoStore(
      "Engine events RPC requires non-negative integer epoch and optional timeoutMs.",
      400,
    );
  }
  const result = await checked.engineManager.waitForEvents(
    checked.connectionId,
    params.epoch,
    params.timeoutMs,
    req.signal,
  );
  if (!result.ok) {
    return textNoStore(result.message, 500);
  }
  return new Response(result.payloadJson, {
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "application/json",
    },
    status: 200,
  });
}

async function handleStorageWipe(
  deps: NativeBridgeHandlerDependencies,
): Promise<Response> {
  const { engineManager, keystoreManager, manifestManager } = deps;
  if (!engineManager && !keystoreManager && !manifestManager) {
    return textNoStore("Native storage backend is unavailable.", 503);
  }
  try {
    await engineManager?.wipeOwnStorage();
    await manifestManager?.wipeAll();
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
  if (pathname === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
    return handleEngineEventsRequest(req, deps.engineManager);
  }
  if (isNativeKeystorePath(pathname)) {
    return handleNativeKeystoreRequest(
      pathname,
      req,
      deps.keystoreManager ?? null,
    );
  }
  if (isNativeManifestPath(pathname)) {
    return handleNativeManifestRequest(
      pathname,
      req,
      deps.manifestManager ?? null,
    );
  }
  if (isNativeSaveFileStreamPath(pathname)) {
    return handleNativeSaveFileStreamRequest(
      pathname,
      req,
      deps.saveFileStreamManager ?? null,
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
