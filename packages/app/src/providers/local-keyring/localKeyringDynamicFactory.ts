import type { LocalKeyring } from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  browserLocalKeyringFactory,
  createDynamicLocalKeyring,
  type LocalKeyringFactory,
  type LocalKeyringLockEnvironment,
  type LockState,
} from "./localKeyringLockSupport";

interface DynamicKeyringState {
  readonly browserCreateLocalKeyring: (pinCode: string | null) => LocalKeyring;
  readonly canManagePinCode: boolean;
  readonly hostCreateLocalKeyring: (() => LocalKeyring) | undefined;
  readonly pinCodeEnabled: boolean;
  readonly revision: number;
  readonly unlockedPinCode: string | null;
}

type DynamicKeyringCapability = "host" | "pin" | "plain";

interface DynamicKeyringIdentity {
  readonly capability: DynamicKeyringCapability;
  readonly factory:
    | (() => LocalKeyring)
    | ((pinCode: string | null) => LocalKeyring);
  readonly revision: number;
}

interface DynamicKeyringPlan {
  readonly create: () => LocalKeyring;
  readonly identity: DynamicKeyringIdentity;
}

function sameDynamicKeyringIdentity(
  left: DynamicKeyringIdentity,
  right: DynamicKeyringIdentity,
): boolean {
  return (
    left.capability === right.capability &&
    left.factory === right.factory &&
    left.revision === right.revision
  );
}

/**
 * Maps the current lock/PIN/host state to the keyring it should produce, plus a
 * secret-free identity for that configuration. Returns null when no keyring is
 * available (locked, or PIN management unsupported), which the dynamic keyring
 * surfaces as a locked keyring.
 */
function planDynamicLocalKeyring(
  state: DynamicKeyringState,
): DynamicKeyringPlan | null {
  if (state.hostCreateLocalKeyring) {
    const hostCreateLocalKeyring = state.hostCreateLocalKeyring;
    return {
      create: () => hostCreateLocalKeyring(),
      identity: {
        capability: "host",
        factory: hostCreateLocalKeyring,
        revision: state.revision,
      },
    };
  }
  if (!state.canManagePinCode) {
    return null;
  }
  if (!state.pinCodeEnabled) {
    return {
      create: () => state.browserCreateLocalKeyring(null),
      identity: {
        capability: "plain",
        factory: state.browserCreateLocalKeyring,
        revision: state.revision,
      },
    };
  }
  if (!state.unlockedPinCode) {
    return null;
  }

  const pinCode = state.unlockedPinCode;
  return {
    create: () => state.browserCreateLocalKeyring(pinCode),
    identity: {
      capability: "pin",
      factory: state.browserCreateLocalKeyring,
      revision: state.revision,
    },
  };
}

export function useDynamicLocalKeyringFactory(input: {
  readonly createBrowserLocalKeyring?: (pinCode: string | null) => LocalKeyring;
  readonly environment: LocalKeyringLockEnvironment;
  readonly lockState: LockState;
  readonly unlockedPinCode: string | null;
}): LocalKeyringFactory {
  // Memoized so the shell's keystore / key-material config is baked in once.
  // The cached keyring's identity compares this by reference, so minting a
  // fresh closure per render would drop the cached keyring on every render.
  const browserCreateLocalKeyring = useMemo(
    () =>
      input.createBrowserLocalKeyring ??
      browserLocalKeyringFactory({
        createLocalKeyringManifestStore:
          input.environment.hostCreateLocalKeyringManifestStore,
        createWrappingKeyKeystore:
          input.environment.hostCreateWrappingKeyKeystore,
        keyMaterialStorage: input.environment.keyMaterialStorage,
      }),
    [
      input.createBrowserLocalKeyring,
      input.environment.hostCreateLocalKeyringManifestStore,
      input.environment.hostCreateWrappingKeyKeystore,
      input.environment.keyMaterialStorage,
    ],
  );
  const stateRef = useRef<DynamicKeyringState>({
    browserCreateLocalKeyring,
    canManagePinCode: input.environment.canManagePinCode,
    hostCreateLocalKeyring: input.environment.hostCreateLocalKeyring,
    pinCodeEnabled: input.lockState.pinCodeEnabled,
    revision: input.lockState.revision,
    unlockedPinCode: input.unlockedPinCode,
  });
  stateRef.current = {
    browserCreateLocalKeyring,
    canManagePinCode: input.environment.canManagePinCode,
    hostCreateLocalKeyring: input.environment.hostCreateLocalKeyring,
    pinCodeEnabled: input.lockState.pinCodeEnabled,
    revision: input.lockState.revision,
    unlockedPinCode: input.unlockedPinCode,
  };
  // Cache the resolved underlying keyring across calls so repeated operations
  // reuse one open store set instead of churning IndexedDB connections.
  const cacheRef = useRef<{
    readonly identity: DynamicKeyringIdentity;
    readonly keyring: LocalKeyring;
  } | null>(null);
  const closeCachedKeyring = useCallback(() => {
    const cached = cacheRef.current;
    cacheRef.current = null;
    cached?.keyring.close?.();
  }, []);

  // Drop the cached keyring eagerly when configuration changes so locking
  // clears any cached PIN-bearing keyring immediately.
  useEffect(() => {
    const identity = planDynamicLocalKeyring(stateRef.current)?.identity;
    if (
      cacheRef.current &&
      (!identity ||
        !sameDynamicKeyringIdentity(cacheRef.current.identity, identity))
    ) {
      closeCachedKeyring();
    }
  }, [
    browserCreateLocalKeyring,
    closeCachedKeyring,
    input.environment.canManagePinCode,
    input.environment.hostCreateLocalKeyring,
    input.lockState.pinCodeEnabled,
    input.lockState.revision,
    input.unlockedPinCode,
  ]);
  useEffect(() => closeCachedKeyring, [closeCachedKeyring]);

  return useMemo((): LocalKeyringFactory => {
    return Object.assign(
      (): LocalKeyring =>
        createDynamicLocalKeyring(() => {
          const plan = planDynamicLocalKeyring(stateRef.current);
          if (!plan) {
            closeCachedKeyring();
            return null;
          }
          const cached = cacheRef.current;
          if (
            cached &&
            sameDynamicKeyringIdentity(cached.identity, plan.identity)
          ) {
            return cached.keyring;
          }
          closeCachedKeyring();
          const keyring = plan.create();
          cacheRef.current = { identity: plan.identity, keyring };
          return keyring;
        }, closeCachedKeyring),
      {
        invalidateCachedKeyring: () => {
          closeCachedKeyring();
        },
      },
    );
  }, [closeCachedKeyring]);
}
