import type { LocalKeyring } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useMemo,
} from "react";
import { reportLockFailure } from "./localKeyringLockDiagnostics";
import {
  canRunPinCodeAction,
  createPlainKeystore,
  type LocalKeyringFactory,
  type LocalKeyringLockEnvironment,
  type LocalKeyringLockStatus,
  type LockState,
  pinCodeConfigKey,
  rewrapExistingManifests,
  rewrapExistingManifestsWithPin,
  verifyPinCode,
} from "./localKeyringLockSupport";
import { pinCodePolicyError } from "./pinCodePolicy";

export { useDynamicLocalKeyringFactory } from "./localKeyringDynamicFactory";

export interface LocalKeyringLockContextValue {
  readonly canManagePinCode: boolean;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly isLocked: boolean;
  readonly pinCodeEnabled: boolean;
  readonly revision: number;
  readonly status: LocalKeyringLockStatus;
  clearPinCode(pinCode: string): Promise<boolean>;
  isLockedNow(): boolean;
  lock(): boolean;
  setPinCode(pinCode: string): Promise<boolean>;
  unlock(pinCode: string): Promise<boolean>;
  verifyPinCode(pinCode: string, signal?: AbortSignal): Promise<boolean>;
}

export function useVerifyPinCodeAction(
  environment: LocalKeyringLockEnvironment,
): (pinCode: string, signal?: AbortSignal) => Promise<boolean> {
  return useCallback(
    async (pinCode: string, signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted || !canRunPinCodeAction(environment, pinCode)) {
        return false;
      }

      try {
        const verified = await verifyPinCode({
          createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
          keyMaterialStorage: environment.keyMaterialStorage,
          manifestStore: environment.manifestStore,
          pinCode,
          scopes: environment.scopes,
        });
        return !signal?.aborted && verified;
      } catch (error) {
        if (signal?.aborted) return false;
        reportLockFailure(environment, error);
        throw error;
      }
    },
    [environment],
  );
}

export function useUnlockAction(input: {
  readonly environment: LocalKeyringLockEnvironment;
  readonly isLockedRef?: MutableRefObject<boolean> | undefined;
  readonly setLockState: Dispatch<SetStateAction<LockState>>;
  readonly setUnlockedPinCode: Dispatch<SetStateAction<string | null>>;
}): (pinCode: string) => Promise<boolean> {
  const { environment, isLockedRef, setLockState, setUnlockedPinCode } = input;
  const verify = useVerifyPinCodeAction(environment);
  return useCallback(
    async (pinCode: string): Promise<boolean> => {
      try {
        if (!(await verify(pinCode))) return false;
      } catch {
        return false;
      }

      if (isLockedRef) isLockedRef.current = false;
      setUnlockedPinCode(pinCode);
      setLockState((current) => ({
        pinCodeEnabled: true,
        revision: current.revision + 1,
        status: "unlocked",
      }));
      return true;
    },
    [isLockedRef, setLockState, setUnlockedPinCode, verify],
  );
}

export function useLockAction(input: {
  readonly isLockedRef?: MutableRefObject<boolean> | undefined;
  readonly lockState: LockState;
  readonly setLockState: Dispatch<SetStateAction<LockState>>;
  readonly setUnlockedPinCode: Dispatch<SetStateAction<string | null>>;
}): () => boolean {
  const { isLockedRef, lockState, setLockState, setUnlockedPinCode } = input;
  return useCallback((): boolean => {
    if (!lockState.pinCodeEnabled || lockState.status === "locked") {
      return false;
    }

    if (isLockedRef) isLockedRef.current = true;
    setUnlockedPinCode(null);
    setLockState((current) =>
      current.pinCodeEnabled
        ? {
            pinCodeEnabled: true,
            revision: current.revision + 1,
            status: "locked",
          }
        : current,
    );
    return true;
  }, [
    isLockedRef,
    lockState.pinCodeEnabled,
    lockState.status,
    setLockState,
    setUnlockedPinCode,
  ]);
}

export function useSetPinCodeAction(input: {
  readonly environment: LocalKeyringLockEnvironment;
  readonly setLockState: Dispatch<SetStateAction<LockState>>;
  readonly setUnlockedPinCode: Dispatch<SetStateAction<string | null>>;
  readonly unlockedPinCode: string | null;
}): (pinCode: string) => Promise<boolean> {
  const { environment, setLockState, setUnlockedPinCode, unlockedPinCode } =
    input;
  return useCallback(
    async (pinCode: string): Promise<boolean> => {
      if (
        !canRunPinCodeAction(environment, pinCode) ||
        // Enforced here as well as in the form so the strength policy holds for
        // any caller, not just the one that renders the validation message.
        pinCodePolicyError(pinCode) !== null
      ) {
        return false;
      }

      // The source PIN is the one this session already unlocked with, so a
      // throw here is a genuine rewrap failure.
      let protectedAnyManifest = false;
      try {
        protectedAnyManifest = await rewrapExistingManifestsWithPin({
          createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
          keyMaterialStorage: environment.keyMaterialStorage,
          manifestStore: environment.manifestStore,
          pinCode,
          scopes: environment.scopes,
          sourcePinCode: unlockedPinCode,
        });
      } catch (error) {
        reportLockFailure(environment, error);
        return false;
      }
      if (!protectedAnyManifest) {
        environment.storage?.removeItem(
          pinCodeConfigKey(environment.pinCodeConfigNamespace),
        );
        return false;
      }

      environment.storage?.setItem(
        pinCodeConfigKey(environment.pinCodeConfigNamespace),
        "1",
      );
      setUnlockedPinCode(pinCode);
      setLockState((current) => ({
        pinCodeEnabled: true,
        revision: current.revision + 1,
        status: "unlocked",
      }));
      return true;
    },
    [environment, setLockState, setUnlockedPinCode, unlockedPinCode],
  );
}

export function useClearPinCodeAction(input: {
  readonly environment: LocalKeyringLockEnvironment;
  readonly setLockState: Dispatch<SetStateAction<LockState>>;
  readonly setUnlockedPinCode: Dispatch<SetStateAction<string | null>>;
}): (pinCode: string) => Promise<boolean> {
  const { environment, setLockState, setUnlockedPinCode } = input;
  return useCallback(
    async (pinCode: string): Promise<boolean> => {
      if (!canRunPinCodeAction(environment, pinCode)) {
        return false;
      }

      // Screen out a wrong PIN before the rewrap: it would otherwise surface as
      // an unwrap throw mid-rewrap, indistinguishable from a real failure.
      let verified = false;
      try {
        verified = await verifyPinCode({
          createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
          keyMaterialStorage: environment.keyMaterialStorage,
          manifestStore: environment.manifestStore,
          pinCode,
          scopes: environment.scopes,
        });
      } catch (error) {
        reportLockFailure(environment, error);
        return false;
      }
      if (!verified) {
        return false;
      }

      const targetKeystore = createPlainKeystore({
        createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
        keyMaterialStorage: environment.keyMaterialStorage,
      });
      try {
        await rewrapExistingManifests({
          createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
          keyMaterialStorage: environment.keyMaterialStorage,
          manifestStore: environment.manifestStore,
          scopes: environment.scopes,
          sourcePinCode: pinCode,
          targetKeystore,
        });
      } catch (error) {
        reportLockFailure(environment, error);
        return false;
      } finally {
        targetKeystore.close?.();
      }

      environment.storage?.removeItem(
        pinCodeConfigKey(environment.pinCodeConfigNamespace),
      );
      setUnlockedPinCode(null);
      setLockState((current) => ({
        pinCodeEnabled: false,
        revision: current.revision + 1,
        status: "unlocked",
      }));
      return true;
    },
    [environment, setLockState, setUnlockedPinCode],
  );
}

export function useLocalKeyringLockContextValue(input: {
  readonly clearPinCode: (pinCode: string) => Promise<boolean>;
  readonly createLocalKeyring: () => LocalKeyring;
  readonly environment: LocalKeyringLockEnvironment;
  readonly isLockedNow: () => boolean;
  readonly lock: () => boolean;
  readonly lockState: LockState;
  readonly setPinCode: (pinCode: string) => Promise<boolean>;
  readonly unlock: (pinCode: string) => Promise<boolean>;
  readonly verifyPinCode: LocalKeyringLockContextValue["verifyPinCode"];
}): LocalKeyringLockContextValue {
  const {
    clearPinCode,
    createLocalKeyring,
    environment,
    isLockedNow,
    lock,
    lockState,
    setPinCode,
    unlock,
    verifyPinCode,
  } = input;
  return useMemo(
    () => ({
      canManagePinCode: environment.canManagePinCode,
      clearPinCode,
      createLocalKeyring:
        environment.canManagePinCode || environment.hostCreateLocalKeyring
          ? createLocalKeyring
          : undefined,
      isLocked: lockState.status === "locked",
      isLockedNow,
      lock,
      pinCodeEnabled: lockState.pinCodeEnabled,
      revision: lockState.revision,
      setPinCode,
      status: lockState.status,
      unlock,
      verifyPinCode,
    }),
    [
      environment.canManagePinCode,
      environment.hostCreateLocalKeyring,
      clearPinCode,
      createLocalKeyring,
      isLockedNow,
      lock,
      setPinCode,
      unlock,
      verifyPinCode,
      lockState.pinCodeEnabled,
      lockState.revision,
      lockState.status,
    ],
  );
}
