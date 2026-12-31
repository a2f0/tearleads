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
  readonly epoch1UserEncryptionSecretKey: Uint8Array | null;
  readonly isAuthenticated: boolean;
  readonly signingFingerprint: string | null | undefined;
  readonly signingPrivateKey: Uint8Array | null;
  readonly userId: string | null | undefined;
}): boolean {
  if (!input.engineClient || !input.apiBaseUrl) return false;
  if (input.isAuthenticated && input.userId) return true;
  // Seedless paired/recovered installs hold no root private key in JS, so the
  // persisted engine enrollment is their sole source for Contacts v2 offline.
  const hasSeedlessEngineIdentity = Boolean(
    !input.signingPrivateKey &&
      !input.epoch1UserEncryptionSecretKey &&
      input.signingFingerprint,
  );
  // Read persisted enrollment while signed out without a bound userId so
  // offline/logged-out enrolled installs keep v2 Contacts, while avoiding a
  // mid-registration (`!isAuthenticated && userId`) pre-read that would fire
  // Contacts promotion before sign-in commits and realtime ack arrives.
  const hasUnboundOfflineIdentity = Boolean(
    !input.userId &&
      (input.signingFingerprint ||
        input.signingPrivateKey ||
        input.epoch1UserEncryptionSecretKey),
  );
  return hasSeedlessEngineIdentity || hasUnboundOfflineIdentity;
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
  const enrollmentEnabled = shouldReadEngineEnrollment({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    engineClient,
    epoch1UserEncryptionSecretKey,
    isAuthenticated: runtime.auth.isAuthenticated,
    signingFingerprint: runtime.crypto.signingFingerprint,
    signingPrivateKey,
    userId: runtime.auth.userId,
  });
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    allowAnyUser: !runtime.auth.userId,
    apiBaseUrl: hostConfig?.apiBaseUrl,
    enabled: enrollmentEnabled,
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
  const awaitingEngineEnrollment = enrollmentEnabled && !enrollmentLoaded;
  // Once a v2 source is present, `deriveUserSystemContainers` ignores
  // `isAuthenticated`, so omit auth flips from the scope to avoid flashing
  // EMPTY and needlessly re-deriving across login/logout transitions.
  const effectiveIsAuthenticated =
    precomputedContactsV2Slot || epoch1UserEncryptionSecretKey
      ? false
      : runtime.auth.isAuthenticated;
  const scope = useMemo(
    () =>
      !awaitingEngineEnrollment &&
      (precomputedContactsV2Slot ||
        epoch1UserEncryptionSecretKey ||
        signingPrivateKey)
        ? {
            epoch1UserEncryptionSecretKey,
            isAuthenticated: effectiveIsAuthenticated,
            organizationId,
            precomputedContactsV2Slot,
            rootContainerId: effectiveRootContainerId,
            signingPrivateKey,
          }
        : null,
    [
      awaitingEngineEnrollment,
      effectiveIsAuthenticated,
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
