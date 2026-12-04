import { ownsContainerStore } from "../containerState/storeScope";
import type { ContainerContentsStoreRuntime } from "../syncAgent/syncAgentTypes";
import type { ContainerContentsStoreState } from "../types";

export type ContainerWriteGuard = () => boolean;

export function didContainerWriteRuntimeChange(
  previousRuntime: ContainerContentsStoreRuntime,
  currentRuntime: ContainerContentsStoreRuntime,
): boolean {
  return (
    previousRuntime.scopeGeneration !== currentRuntime.scopeGeneration ||
    previousRuntime.adoptRootContainer !== currentRuntime.adoptRootContainer ||
    previousRuntime.apiClient !== currentRuntime.apiClient ||
    previousRuntime.auth.defaultOrganizationId !==
      currentRuntime.auth.defaultOrganizationId ||
    previousRuntime.auth.isAuthenticated !==
      currentRuntime.auth.isAuthenticated ||
    previousRuntime.auth.organizationId !==
      currentRuntime.auth.organizationId ||
    previousRuntime.auth.userId !== currentRuntime.auth.userId ||
    previousRuntime.crypto.encapsulationKeyPair !==
      currentRuntime.crypto.encapsulationKeyPair ||
    previousRuntime.crypto.userEncryptionSecretKeys !==
      currentRuntime.crypto.userEncryptionSecretKeys ||
    previousRuntime.crypto.signingFingerprint !==
      currentRuntime.crypto.signingFingerprint ||
    previousRuntime.crypto.signingKeyPair !==
      currentRuntime.crypto.signingKeyPair ||
    previousRuntime.infra.blobStore !== currentRuntime.infra.blobStore ||
    previousRuntime.infra.dbStatus !== currentRuntime.infra.dbStatus ||
    previousRuntime.infra.documentProjectors !==
      currentRuntime.infra.documentProjectors ||
    previousRuntime.infra.execSql !== currentRuntime.infra.execSql ||
    previousRuntime.resolveTrustedUserIdentity !==
      currentRuntime.resolveTrustedUserIdentity ||
    previousRuntime.state.containerId !== currentRuntime.state.containerId ||
    previousRuntime.state.domainScope !== currentRuntime.state.domainScope
  );
}

export function captureContainerWriteGeneration(
  state: ContainerContentsStoreState,
): ContainerWriteGuard {
  const lifecycleGeneration = state.lifecycleGeneration;
  const persistence = state.persistence;
  const runtime = state.runtime;
  const writeGeneration = state.writeGeneration;
  return () =>
    ownsContainerStore(state) &&
    state.lifecycleGeneration === lifecycleGeneration &&
    state.persistence === persistence &&
    state.writeGeneration === writeGeneration &&
    !didContainerWriteRuntimeChange(runtime, state.runtime);
}
