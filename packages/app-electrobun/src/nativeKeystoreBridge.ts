import {
  createBoundedPostJsonBridge,
  emptyNoStore,
  jsonNoStore,
  readRequiredString,
  textNoStore,
} from "./nativeBridgeHttp";
import {
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "./nativeBridgeProtocol";
import type { NativeKeystoreManager } from "./nativeKeystoreManager";

const MAX_KEYSTORE_JSON_BYTES = 256 * 1024;

function readBase64Field(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" ? value : null;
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

const keystoreBridge = createBoundedPostJsonBridge<NativeKeystoreManager>({
  dispatch: dispatchKeystoreAction,
  maxBytes: MAX_KEYSTORE_JSON_BYTES,
  paths: [
    ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
    ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
    ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
    ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ],
  subject: "OS keystore",
});

export const isNativeKeystorePath = keystoreBridge.matches;
export const handleNativeKeystoreRequest = keystoreBridge.handle;
