import type { EngineClient } from "@tearleads/client-sdk";
import { useOptionalIdentitySigningFingerprint } from "../identity/IdentityProvider";
import { useOptionalEngineHost } from "./EngineProvider";
import { resolveReadyEngineClientForIdentity } from "./resolveReadyEngineClientForIdentity";

/**
 * Resolves the ready `EngineClient` bound to the active identity's signing
 * fingerprint, returning `null` while an identity switch is moving the engine
 * lifecycle between SQLite databases or when no identity is loaded.
 */
export function useIdentityEngineClient(): EngineClient | null {
  const engineHost = useOptionalEngineHost();
  const expectedSigningFingerprint = useOptionalIdentitySigningFingerprint();
  return resolveReadyEngineClientForIdentity(
    engineHost
      ? {
          engineState: engineHost.state,
          lifecycle: engineHost.lifecycleSnapshot,
        }
      : null,
    expectedSigningFingerprint,
  );
}
