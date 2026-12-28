import {
  createBoundedPostJsonBridge,
  emptyNoStore,
  jsonNoStore,
  readRequiredString,
  textNoStore,
} from "./nativeBridgeHttp";
import { ELECTROBUN_NATIVE_MANIFEST_PATHS } from "./nativeBridgeProtocol";
import type { NativeManifestManager } from "./nativeManifestManager";

const MAX_MANIFEST_REQUEST_BYTES = 128 * 1024;

async function dispatchManifestAction(
  pathname: string,
  body: object,
  manager: NativeManifestManager,
): Promise<Response> {
  const scopeHash = readRequiredString(body, "scopeHash");
  if (!scopeHash) {
    return textNoStore("Missing manifest scopeHash.", 400);
  }
  switch (pathname) {
    case ELECTROBUN_NATIVE_MANIFEST_PATHS.load:
      return jsonNoStore({ manifestJson: await manager.load(scopeHash) }, 200);
    case ELECTROBUN_NATIVE_MANIFEST_PATHS.delete:
      await manager.delete(scopeHash);
      return emptyNoStore(204);
    case ELECTROBUN_NATIVE_MANIFEST_PATHS.createIfAbsent:
    case ELECTROBUN_NATIVE_MANIFEST_PATHS.save: {
      const manifestJson = readRequiredString(body, "manifestJson");
      if (!manifestJson) {
        return textNoStore("Missing manifestJson.", 400);
      }
      if (pathname === ELECTROBUN_NATIVE_MANIFEST_PATHS.createIfAbsent) {
        return jsonNoStore(
          await manager.createIfAbsent(scopeHash, manifestJson),
          200,
        );
      }
      await manager.save(scopeHash, manifestJson);
      return emptyNoStore(204);
    }
    default:
      return textNoStore("Not found", 404);
  }
}

const manifestBridge = createBoundedPostJsonBridge<NativeManifestManager>({
  dispatch: dispatchManifestAction,
  maxBytes: MAX_MANIFEST_REQUEST_BYTES,
  paths: Object.values(ELECTROBUN_NATIVE_MANIFEST_PATHS),
  subject: "keyring manifest",
});

export const isNativeManifestPath = manifestBridge.matches;
export const handleNativeManifestRequest = manifestBridge.handle;
