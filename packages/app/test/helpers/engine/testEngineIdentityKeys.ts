import {
  createEngineIdentityKeys,
  type EngineIdentityKeys,
} from "@tearleads/client-sdk";
import { openNativeMemoryEngine } from "@tearleads/core/native";

/** Identity keys from the real native engine, as the native shells get them. */
export const testEngineIdentityKeys: EngineIdentityKeys =
  createEngineIdentityKeys(async (requestBytes) => {
    const engine = openNativeMemoryEngine();
    try {
      return engine.callRawProto(requestBytes);
    } finally {
      engine.close();
    }
  });
