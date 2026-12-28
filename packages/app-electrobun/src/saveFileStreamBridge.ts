import {
  emptyNoStore,
  errorMessage,
  jsonNoStore,
  PayloadTooLargeError,
  readBoundedBinaryBody,
  readBoundedJsonObject,
  readRequiredString,
  textNoStore,
} from "./nativeBridgeHttp";
import { NativeBridgeStatusError } from "./nativeScopedLock";
import {
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER,
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS,
} from "./saveFileBridge";
import { isDiskFullFsError } from "./saveFileStreamFs";
import {
  MAX_SAVE_FILE_STREAM_CHUNK_BYTES,
  type SaveFileStreamManager,
} from "./saveFileStreamManager";

const MAX_SAVE_FILE_STREAM_JSON_BYTES = 16 * 1024;
const SAVE_FILE_STREAM_PATH_SET = new Set<string>(
  Object.values(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS),
);

export function isNativeSaveFileStreamPath(pathname: string): boolean {
  return SAVE_FILE_STREAM_PATH_SET.has(pathname);
}

function errorResponse(error: unknown): Response {
  if (error instanceof NativeBridgeStatusError) {
    return textNoStore(error.message, error.status);
  }
  if (isDiskFullFsError(error)) {
    return textNoStore(errorMessage(error), 507);
  }
  return textNoStore(errorMessage(error), 500);
}

async function readStreamJsonField(
  req: Request,
  action: string,
  field: string,
): Promise<
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly response: Response }
> {
  const body = await readBoundedJsonObject(
    req,
    MAX_SAVE_FILE_STREAM_JSON_BYTES,
  );
  if (body === "too-large") {
    return {
      ok: false,
      response: textNoStore(
        `File-save stream ${action} payload is too large.`,
        413,
      ),
    };
  }
  const value = body ? readRequiredString(body, field) : null;
  if (!value) {
    return {
      ok: false,
      response: textNoStore(
        `File-save stream ${action} requires ${field}.`,
        400,
      ),
    };
  }
  return { ok: true, value };
}

async function handleBegin(
  req: Request,
  manager: SaveFileStreamManager,
): Promise<Response> {
  const field = await readStreamJsonField(req, "begin", "fileName");
  if (!field.ok) {
    return field.response;
  }
  try {
    return jsonNoStore(await manager.begin(field.value), 201);
  } catch (error) {
    return errorResponse(error);
  }
}

async function handleChunk(
  req: Request,
  manager: SaveFileStreamManager,
): Promise<Response> {
  const streamId =
    req.headers.get(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER)?.trim() ?? "";
  if (streamId.length === 0) {
    return textNoStore(
      `File-save stream chunk requires ${ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER} header.`,
      400,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBinaryBody(req, MAX_SAVE_FILE_STREAM_CHUNK_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return textNoStore(error.message, 413);
    }
    throw error;
  }
  try {
    await manager.appendChunk(streamId, bytes);
    return emptyNoStore(204);
  } catch (error) {
    return errorResponse(error);
  } finally {
    bytes.fill(0);
  }
}

async function handleStreamLifecycle(
  req: Request,
  manager: SaveFileStreamManager,
  action: "finish" | "abort",
): Promise<Response> {
  const field = await readStreamJsonField(req, action, "streamId");
  if (!field.ok) {
    return field.response;
  }
  try {
    if (action === "finish") {
      return jsonNoStore(await manager.finish(field.value), 200);
    }
    await manager.abort(field.value);
    return emptyNoStore(204);
  } catch (error) {
    return errorResponse(error);
  }
}

export function handleNativeSaveFileStreamRequest(
  pathname: string,
  req: Request,
  manager: SaveFileStreamManager | null,
): Promise<Response> {
  if (!manager) {
    return Promise.resolve(
      textNoStore("Native file-save stream backend is unavailable.", 503),
    );
  }
  switch (pathname) {
    case ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin:
      return handleBegin(req, manager);
    case ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk:
      return handleChunk(req, manager);
    case ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.finish:
      return handleStreamLifecycle(req, manager, "finish");
    case ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.abort:
      return handleStreamLifecycle(req, manager, "abort");
    default:
      return Promise.resolve(textNoStore("Not found", 404));
  }
}
