import type { Tearleads } from "@tearleads/client-sdk";
import { type MutableRefObject, useCallback, useState } from "react";
import { clearLocalFavoritesForScope } from "../../stores/favorites/localFavoritesStorage";
import { clearSecurityIncidentAcknowledgement } from "../../stores/security-incidents/securityIncidentAcknowledgement";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import type {
  LocalIdentityRepository,
  LocalIdentitySummary,
} from "./localIdentityRegistry";
import { purgeIdentityBlobStores } from "./purgeIdentityBlobStores";

export interface DestroyKeyOptions {
  readonly allowDuringAccountDeletion?: boolean | undefined;
  readonly onRemainingIdentities?: (
    identities: readonly LocalIdentitySummary[],
  ) => void;
}

export const KEYCHAIN_LOCKED_DESTROY_ERROR =
  "Local keychain is locked. Unlock to finish removing local keys and data from this device.";

function assertKeyringUnlocked(
  isKeyringLocked: (() => boolean) | undefined,
): void {
  if (isKeyringLocked?.()) {
    throw new Error(KEYCHAIN_LOCKED_DESTROY_ERROR);
  }
}

export function useDestroyKey(input: {
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly isKeyringLocked?: (() => boolean) | undefined;
  readonly localPersistence: LocalIdentityRepository | null;
  readonly onIdentitiesChanged: (
    identities: readonly LocalIdentitySummary[],
  ) => void;
  readonly onIdentityRemoved: (signingFingerprint: string) => void;
  readonly purgeIdentityDatabase: (signingFingerprint: string) => Promise<void>;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly tearleads: Tearleads;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}) {
  const {
    generationIdRef,
    generationInFlight,
    isKeyringLocked,
    localPersistence,
    onIdentitiesChanged,
    onIdentityRemoved,
    purgeIdentityDatabase,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = input;
  const [identityDestroyed, setIdentityDestroyed] = useState(false);

  const destroyKey = useCallback(
    async (
      signingFingerprint: string,
      options?: DestroyKeyOptions,
    ): Promise<boolean> => {
      assertKeyringUnlocked(isKeyringLocked);
      if (generationInFlight.current || transitionInFlightRef.current) {
        return false;
      }
      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;
      generationInFlight.current = true;
      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      try {
        if (tearleads.identity.signingFingerprint === signingFingerprint) {
          setIdentityDestroyed(true);
          prepareForIdentityTransition(tearleads);
          tearleads.identity.destroy();
        }
        // Keep saved keys until all data is gone. After a partial failure, reload
        // restores the saved identity; it does not resume deletion. Dialog retries
        // use the captured fingerprint rather than the now-keyless SDK.
        await purgeIdentityDatabase(signingFingerprint);
        await purgeIdentityBlobStores(signingFingerprint);
        clearLocalFavoritesForScope(signingFingerprint);
        clearSecurityIncidentAcknowledgement(signingFingerprint);
        onIdentityRemoved(signingFingerprint);
        assertKeyringUnlocked(isKeyringLocked);
        const identities = await localPersistence?.remove(signingFingerprint);
        if (identities) {
          onIdentitiesChanged(identities);
          options?.onRemainingIdentities?.(identities);
        }
        return true;
      } catch (error: unknown) {
        tearleads.logError("Failed to destroy local identity data", error);
        throw error;
      } finally {
        if (generationIdRef.current === generationId) {
          generationInFlight.current = false;
        }
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      generationIdRef,
      generationInFlight,
      isKeyringLocked,
      localPersistence,
      onIdentitiesChanged,
      onIdentityRemoved,
      purgeIdentityDatabase,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );

  return { destroyKey, identityDestroyed };
}
