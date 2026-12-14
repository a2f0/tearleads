import { registerPlugin } from "@capacitor/core";

export interface TearleadsEngineCapabilities {
  readonly hasNativeData: boolean;
  readonly nativeEngine: boolean;
  readonly nativeKeystore: boolean;
}

export interface TearleadsEngineRpcResponse {
  readonly responseJson: string;
}

export interface TearleadsEngineKeystoreEnsureResponse {
  readonly keyId: string;
  readonly provider: string;
}

export interface TearleadsEngineKeystoreWrapResponse {
  readonly algorithm: string;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly keyId: string;
  readonly provider: string;
}

export interface TearleadsEngineKeystoreUnwrapResponse {
  readonly plaintextBase64: string;
}

export interface TearleadsEnginePlugin {
  engineRpc(options: {
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }): Promise<TearleadsEngineRpcResponse>;
  getCapabilities(): Promise<TearleadsEngineCapabilities>;
  keystoreDelete(options: { readonly scopeHash: string }): Promise<void>;
  keystoreEnsure(options: {
    readonly scopeHash: string;
  }): Promise<TearleadsEngineKeystoreEnsureResponse>;
  keystoreUnwrap(options: {
    readonly aadBase64: string;
    readonly ciphertextBase64: string;
    readonly ivBase64: string;
    readonly keyId: string;
  }): Promise<TearleadsEngineKeystoreUnwrapResponse>;
  keystoreWrap(options: {
    readonly aadBase64: string;
    readonly keyId: string;
    readonly plaintextBase64: string;
  }): Promise<TearleadsEngineKeystoreWrapResponse>;
  storageWipe(): Promise<void>;
}

export const TearleadsEngine: TearleadsEnginePlugin =
  registerPlugin<TearleadsEnginePlugin>("TearleadsEngine");

export async function resolveCapacitorNativeEngineCapabilities(
  plugin: TearleadsEnginePlugin = TearleadsEngine,
): Promise<TearleadsEngineCapabilities> {
  const raw: unknown = await plugin.getCapabilities();
  if (typeof raw !== "object" || raw === null) {
    throw new Error("TearleadsEngine.getCapabilities returned invalid data.");
  }
  const hasNativeData = Reflect.get(raw, "hasNativeData");
  const nativeEngine = Reflect.get(raw, "nativeEngine");
  const nativeKeystore = Reflect.get(raw, "nativeKeystore");
  if (
    typeof hasNativeData !== "boolean" ||
    typeof nativeEngine !== "boolean" ||
    typeof nativeKeystore !== "boolean"
  ) {
    throw new Error(
      "TearleadsEngine.getCapabilities returned malformed flags.",
    );
  }
  return {
    hasNativeData,
    nativeEngine,
    nativeKeystore,
  };
}
