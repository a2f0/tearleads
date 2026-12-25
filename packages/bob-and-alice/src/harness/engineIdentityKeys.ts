import { createEngineIdentityKeys } from "@tearleads/client-sdk";
import { openNativeMemoryEngine } from "@tearleads/core/native";

/** What the native shells give the app to derive the keys of an identity. */
export const nativeIdentityKeys = createEngineIdentityKeys(async (bytes) => {
  const engine = openNativeMemoryEngine();
  try {
    return engine.callRawProto(bytes);
  } finally {
    engine.close();
  }
});
