import { createMockApiClient } from "@tearleads/test-utils";
import { createDomainScope } from "../../../src/data/shared/domainScope";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { rememberDestinationRole } from "../../../src/workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import type { RemoteContainer } from "../../../src/workflows/container-contents/remoteHydration/types";
import { createContainerContentsTestRuntime } from "./containerContentsTestRuntime";

/** Lifecycle/persistence fixtures begin after binding verification. Signed
 * metadata-binding tests exercise the cold verification path separately. */
export function cachedContainerHydrationRuntime(
  containers: readonly Pick<
    RemoteContainer,
    "id" | "organizationId" | "metadataDocumentId"
  >[],
  execSql: ExecSql = async () => {
    throw new Error("Unexpected fixture SQL");
  },
) {
  for (const container of containers) {
    rememberDestinationRole(execSql, container, {
      createSignerUserId: "fixture-user",
      rootContainerId: "fixture-root",
      rootCreateManifestHash: "fixture-root-genesis",
      rootCreateSignerUserId: "fixture-user",
      rootMetadataDocumentId: "fixture-root-metadata",
      metadataDocumentId: container.metadataDocumentId,
      systemSlot: null,
    });
  }
  return createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    organizationId: containers[0]?.organizationId,
    execSql,
    apiClient: createMockApiClient({
      getContainerWriterProjection: async () => {
        throw new Error("Expected a cached binding");
      },
    }),
  });
}
