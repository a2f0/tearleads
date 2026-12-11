import {
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "./nativeBridgeProtocol";
import {
  NativeKeystoreError,
  type NativeKeystoreManager,
} from "./nativeKeystoreManager";

const MAX_KEYSTORE_JSON_BYTES = 256 * 1024;
const UTF8_DECODER = new TextDecoder();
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

function readRequiredString(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readBase64Field(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" ? value : null;
}

async function readKeystoreJson(
  req: Request,
): Promise<object | "too-large" | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (
      Number.isFinite(parsedLength) &&
      parsedLength > MAX_KEYSTORE_JSON_BYTES
    ) {
      return "too-large";
    }
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > MAX_KEYSTORE_JSON_BYTES) {
    return "too-large";
  }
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

async function handleEnsureOrDelete(
  pathname: string,
  body: object,
  keystoreManager: NativeKeystoreManager,
): Promise<Response> {
  const scopeHash = readRequiredString(body, "scopeHash");
  if (!scopeHash) {
    return textNoStore("Missing keystore scopeHash.", 400);
  }
  if (pathname === ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH) {
    await keystoreManager.delete(scopeHash);
    return emptyNoStore(204);
  }
  return jsonNoStore(await keystoreManager.ensure(scopeHash), 200);
}

async function handleWrap(
  body: object,
  keystoreManager: NativeKeystoreManager,
): Promise<Response> {
  const keyId = readRequiredString(body, "keyId");
  const aadBase64 = readBase64Field(body, "aadBase64");
  const plaintextBase64 = readBase64Field(body, "plaintextBase64");
  if (!keyId || aadBase64 === null || plaintextBase64 === null) {
    return textNoStore("Missing keystore wrap parameters.", 400);
  }
  return jsonNoStore(
    await keystoreManager.wrap({ aadBase64, keyId, plaintextBase64 }),
    200,
  );
}

async function handleUnwrap(
  body: object,
  keystoreManager: NativeKeystoreManager,
): Promise<Response> {
  const keyId = readRequiredString(body, "keyId");
  const aadBase64 = readBase64Field(body, "aadBase64");
  const ivBase64 = readRequiredString(body, "ivBase64");
  const ciphertextBase64 = readRequiredString(body, "ciphertextBase64");
  if (!keyId || aadBase64 === null || !ivBase64 || !ciphertextBase64) {
    return textNoStore("Missing keystore unwrap parameters.", 400);
  }
  return jsonNoStore(
    await keystoreManager.unwrap({
      aadBase64,
      ciphertextBase64,
      ivBase64,
      keyId,
    }),
    200,
  );
}

function dispatchKeystoreAction(
  pathname: string,
  body: object,
  keystoreManager: NativeKeystoreManager,
): Promise<Response> {
  switch (pathname) {
    case ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH:
    case ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH:
      return handleEnsureOrDelete(pathname, body, keystoreManager);
    case ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH:
      return handleWrap(body, keystoreManager);
    case ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH:
      return handleUnwrap(body, keystoreManager);
    default:
      return Promise.resolve(textNoStore("Not found", 404));
  }
}

export function isNativeKeystorePath(pathname: string): boolean {
  return (
    pathname === ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH ||
    pathname === ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH ||
    pathname === ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH ||
    pathname === ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH
  );
}

export async function handleNativeKeystoreRequest(
  pathname: string,
  req: Request,
  keystoreManager: NativeKeystoreManager | null,
): Promise<Response> {
  if (req.method !== "POST") {
    return textNoStore("Method not allowed", 405);
  }
  if (!keystoreManager) {
    return textNoStore("Native OS keystore backend is unavailable.", 503);
  }
  const body = await readKeystoreJson(req);
  if (body === "too-large") {
    return textNoStore("Keystore request payload is too large.", 413);
  }
  if (!body) {
    return textNoStore("Invalid keystore request payload.", 400);
  }
  try {
    return await dispatchKeystoreAction(pathname, body, keystoreManager);
  } catch (error) {
    if (error instanceof NativeKeystoreError) {
      return textNoStore(error.message, error.status);
    }
    return textNoStore(
      error instanceof Error ? error.message : String(error),
      500,
    );
  }
}
