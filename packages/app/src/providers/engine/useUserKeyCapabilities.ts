import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { useMemo } from "react";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import { useEngineDeviceEnrollment } from "./useEngineDeviceEnrollment";
import { useIdentityEngineClient } from "./useIdentityEngineClient";

/** What this install can do as its user, whoever holds the keys for it. */
export interface UserKeyCapabilities {
  readonly canDecrypt: boolean;
  readonly canSign: boolean;
}

/**
 * The engine keeps the keys of an enrolled device, so the page holds none on an
 * install that was paired or recovered. A removed device can do nothing, also
 * where the page still holds the root keys.
 */
export function deriveUserKeyCapabilities(
  crypto: Pick<
    RuntimeSnapshot["crypto"],
    | "encapsulationKeyPair"
    | "signingFingerprint"
    | "signingKeyPair"
    | "userEncryptionSecretKeys"
  >,
  enrollment: Pick<
    EngineDeviceEnrollmentSummary,
    "keyEpochCount" | "status"
  > | null,
): UserKeyCapabilities {
  if (!crypto.signingFingerprint || enrollment?.status === "removed") {
    return { canDecrypt: false, canSign: false };
  }
  const enrolled = enrollment?.status === "enrolled";
  return {
    canDecrypt: Boolean(
      crypto.encapsulationKeyPair ||
        crypto.userEncryptionSecretKeys?.length ||
        (enrolled && enrollment.keyEpochCount),
    ),
    canSign: enrolled || crypto.signingKeyPair !== null,
  };
}

export function useUserKeyCapabilities(
  runtime: Pick<RuntimeSnapshot, "auth" | "crypto">,
): UserKeyCapabilities {
  const engineClient = useIdentityEngineClient();
  const { enrollment } = useEngineDeviceEnrollment({
    apiBaseUrl: useOptionalAppHostConfig()?.apiBaseUrl,
    enabled: runtime.auth.isAuthenticated,
    engineClient,
    userId: runtime.auth.userId,
  });
  const { canDecrypt, canSign } = deriveUserKeyCapabilities(
    runtime.crypto,
    enrollment,
  );
  return useMemo(() => ({ canDecrypt, canSign }), [canDecrypt, canSign]);
}
