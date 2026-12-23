import { useOptionalIdentitySigningFingerprint } from "../identity/IdentityProvider";
import { useOptionalEngineHost } from "./EngineProvider";
import { isEngineOpeningForIdentity } from "./resolveReadyEngineClientForIdentity";

/**
 * Whether `useIdentityEngineClient` is `null` only until the engine of the
 * active identity has opened. Always `false` in a host without an engine, and
 * while there is no identity to open one for.
 */
export function useIsIdentityEngineOpening(): boolean {
  const engineHost = useOptionalEngineHost();
  const signingFingerprint = useOptionalIdentitySigningFingerprint();
  if (!engineHost?.available || !signingFingerprint) return false;
  return isEngineOpeningForIdentity(
    {
      engineState: engineHost.state,
      lifecycle: engineHost.lifecycleSnapshot,
    },
    signingFingerprint,
  );
}
