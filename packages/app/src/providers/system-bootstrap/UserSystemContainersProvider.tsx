import {
  deriveUserSystemContainers,
  type SystemContainerScope,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";
import { useAsyncDerivedState } from "../../utils/useAsyncDerivedState";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";

const UserSystemContainersContext =
  createContext<ReadonlyArray<UserSystemContainer> | null>(null);

const EMPTY: ReadonlyArray<UserSystemContainer> = [];
const emptyResult = () => null;

async function deriveScopedContainers(scope: SystemContainerScope) {
  return { scope, containers: await deriveUserSystemContainers(scope) };
}

export function UserSystemContainersProvider({ children }: PropsWithChildren) {
  const runtime = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const hostConfig = useOptionalAppHostConfig();
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    enabled: Boolean(
      engineClient && runtime.auth.isAuthenticated && runtime.auth.userId,
    ),
    engineClient,
    userId: runtime.auth.userId,
  });
  // `userEncryptionSecretKeys` is ordered newest-first (`deriveUserEncryptionSecretKeys`),
  // so `.at(-1)` is always epoch 1 — permanent across subsequent key-epoch rotations.
  const epoch1UserEncryptionSecretKey =
    runtime.crypto.userEncryptionSecretKeys?.at(-1) ?? null;
  const precomputedContactsV2Slot =
    enrollment?.status === "enrolled" &&
    typeof enrollment.contactsSystemSlotV2 === "string" &&
    isContainerSystemSlot(enrollment.contactsSystemSlotV2)
      ? enrollment.contactsSystemSlotV2
      : null;
  const signingPrivateKey =
    runtime.crypto.signingKeyPair?.signingPrivateKey ?? null;
  const organizationId = runtime.auth.organizationId;
  const rootContainerId = runtime.state.documentContainerId ?? null;
  const awaitingEngineEnrollment =
    Boolean(
      engineClient &&
        hostConfig?.apiBaseUrl &&
        runtime.auth.isAuthenticated &&
        runtime.auth.userId,
    ) && !enrollmentLoaded;
  const scope = useMemo(
    () =>
      !awaitingEngineEnrollment &&
      (precomputedContactsV2Slot ||
        epoch1UserEncryptionSecretKey ||
        signingPrivateKey)
        ? {
            epoch1UserEncryptionSecretKey,
            organizationId,
            precomputedContactsV2Slot,
            rootContainerId,
            signingPrivateKey,
          }
        : null,
    [
      awaitingEngineEnrollment,
      epoch1UserEncryptionSecretKey,
      organizationId,
      precomputedContactsV2Slot,
      rootContainerId,
      signingPrivateKey,
    ],
  );
  const result = useAsyncDerivedState({
    createEmptyValue: emptyResult,
    derive: deriveScopedContainers,
    errorMessage: "Failed to derive system bootstrap slots",
    logError: tearleads.logError,
    source: scope,
  });
  const systemContainers =
    result && result.scope === scope ? result.containers : EMPTY;

  return (
    <UserSystemContainersContext.Provider value={systemContainers}>
      {children}
    </UserSystemContainersContext.Provider>
  );
}

export function useOptionalUserSystemContainers(): ReadonlyArray<UserSystemContainer> {
  return useContext(UserSystemContainersContext) ?? EMPTY;
}

export function useUserSystemContainers(): ReadonlyArray<UserSystemContainer> {
  const systemContainers = useContext(UserSystemContainersContext);
  if (!systemContainers) {
    throw new Error(
      "useUserSystemContainers must be used within a UserSystemContainersProvider.",
    );
  }

  return systemContainers;
}
