import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerContentsStore,
  type ContainerNode,
  createDomainScope,
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useOrganizationProfileContainers } from "./organizationProfileContainers";
import type { OrgManagerOperationScope } from "./orgManagerOperationScope";

afterEach(cleanup);

function createScope(): OrgManagerOperationScope {
  return {
    containerId: "personal-root",
    domainScope: createDomainScope(),
    generation: {},
    organizationId: "org-1",
    signingFingerprint: "signer",
    userId: "user-1",
  };
}

async function systemRootNode(
  kind: "metadata" | "roster",
): Promise<ContainerNode> {
  return {
    effectiveAccessLevel: "admin",
    id: kind === "metadata" ? "provisioned-metadata" : "provisioned-roster",
    kind: "container",
    metadataDocumentId: `${kind}-document`,
    name: kind === "metadata" ? "Organization metadata" : "Roster Profiles",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
    systemSlot:
      kind === "metadata"
        ? await deriveOrganizationMetadataContainerSystemSlot({
            organizationId: "org-1",
          })
        : await deriveOrganizationRosterProfileContainerSystemSlot({
            organizationId: "org-1",
          }),
  };
}

test.each([
  ["metadata", "before-hydration"],
  ["metadata", "foreign-root"],
  ["metadata", "invalid-child"],
  ["metadata", "cached-root"],
  ["roster", "before-hydration"],
  ["roster", "foreign-root"],
  ["roster", "invalid-child"],
  ["roster", "cached-root"],
] as const)(
  "profile editing resolves %s independent root without child creation (%s)",
  async (kind, scenario) => {
    const scope = createScope();
    const expected = await systemRootNode(kind);
    const nodes =
      scenario === "before-hydration"
        ? []
        : [
            {
              ...expected,
              organizationId:
                scenario === "foreign-root" ? "org-2" : expected.organizationId,
              parentId: scenario === "invalid-child" ? "personal-root" : null,
            },
          ];
    const ensureSystemContainer = mock(async () => expected);
    const { result } = renderHook(() =>
      useOrganizationProfileContainers({
        captureOperationScope: () => scope,
        isOperationScopeActive: () => true,
        containerContentsStore: {
          getSnapshot: () => ({ nodes }),
          ensureSystemContainer,
        } as unknown as ContainerContentsStore,
      }),
    );
    const resolved =
      kind === "metadata"
        ? await result.current.ensureOrganizationMetadataContainer()
        : await result.current.ensureRosterProfileContainer();
    expect(resolved).toEqual(scenario === "cached-root" ? expected : null);
    // Independent roots are provisioned server-side and must never queue a
    // local child container creation when not yet listed.
    expect(ensureSystemContainer).toHaveBeenCalledTimes(0);
  },
);

test("profile editing discards roots when its organization scope becomes inactive", async () => {
  const scope = createScope();
  const metadata = await systemRootNode("metadata");
  const { result } = renderHook(() =>
    useOrganizationProfileContainers({
      captureOperationScope: () => scope,
      isOperationScopeActive: () => false,
      containerContentsStore: {
        getSnapshot: () => ({ nodes: [metadata] }),
        ensureSystemContainer: mock(async () => metadata),
      } as unknown as ContainerContentsStore,
    }),
  );
  expect(await result.current.ensureOrganizationMetadataContainer()).toBeNull();
  expect(await result.current.ensureRosterProfileContainer()).toBeNull();
});
