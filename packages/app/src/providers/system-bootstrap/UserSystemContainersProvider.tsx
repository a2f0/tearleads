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

function resolvePrecomputedContactsV2Slot(
  enrollment: ReturnType<typeof useEngineDeviceEnrollment>["enrollment"],
): SystemContainerScope["precomputedContactsV2Slot"] {
  return enrollment?.status === "enrolled" &&
    typeof enrollment.contactsSystemSlotV2 === "string" &&
    isContainerSystemSlot(enrollment.contactsSystemSlotV2)
    ? enrollment.contactsSystemSlotV2
    : null;
}

function shouldReadEngineEnrollment(input: {
  readonly apiBaseUrl: string | null | undefined;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly hasSeedlessEngineIdentity: boolean;
  readonly isAuthenticated: boolean;
  readonly userId: string | null | undefined;
}): boolean {
  return Boolean(
    input.engineClient &&
      input.apiBaseUrl &&
      ((input.isAuthenticated && input.userId) ||
        input.hasSeedlessEngineIdentity),
  );
}

export function UserSystemContainersProvider({ children }: PropsWithChildren) {
  const runtime = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const hostConfig = useOptionalAppHostConfig();
  // `userEncryptionSecretKeys` is ordered newest-first (`deriveUserEncryptionSecretKeys`),
  // so `.at(-1)` is always epoch 1 — permanent across subsequent key-epoch rotations.
  const epoch1UserEncryptionSecretKey =
    runtime.crypto.userEncryptionSecretKeys?.at(-1) ?? null;
  const signingPrivateKey =
    runtime.crypto.signingKeyPair?.signingPrivateKey ?? null;
  // Seedless paired/recovered devices hold no root private key in JS, so the
  // persisted engine enrollment is their sole source for Contacts v2 even while
  // offline or restoring session state.
  const hasSeedlessEngineIdentity = Boolean(
    !signingPrivateKey &&
      !epoch1UserEncryptionSecretKey &&
      runtime.crypto.signingFingerprint,
  );
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    allowAnyUser: hasSeedlessEngineIdentity,
    apiBaseUrl: hostConfig?.apiBaseUrl,
    enabled: shouldReadEngineEnrollment({
      apiBaseUrl: hostConfig?.apiBaseUrl,
      engineClient,
      hasSeedlessEngineIdentity,
      isAuthenticated: runtime.auth.isAuthenticated,
      userId: runtime.auth.userId,
    }),
    engineClient,
    userId: runtime.auth.userId,
  });
  const precomputedContactsV2Slot =
    resolvePrecomputedContactsV2Slot(enrollment);
  const organizationId = runtime.auth.organizationId;
  // `deriveUserSystemContainers` only uses `rootContainerId` before
  // `organizationId` is known; keeping it null afterwards avoids dropping
  // resolved slots back to EMPTY when the root container id arrives later.
  const effectiveRootContainerId = organizationId
    ? null
    : (runtime.state.documentContainerId ?? null);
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
            rootContainerId: effectiveRootContainerId,
            signingPrivateKey,
          }
        : null,
    [
      awaitingEngineEnrollment,
      effectiveRootContainerId,
      epoch1UserEncryptionSecretKey,
      organizationId,
      precomputedContactsV2Slot,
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
