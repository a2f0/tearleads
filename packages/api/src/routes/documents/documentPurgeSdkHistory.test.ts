import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { createTestUser } from "@tearleads/test-utils";
import {
  isDocumentLinkSetMutationResponse,
  isDocumentPurgeProofResponse,
} from "@tearleads/validators/response";
import { grantContainerThroughReadGroup } from "../../../test/helpers/containerGroupGrant";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { postDocumentPurge } from "../../../test/helpers/documentPurge";
import { createChildContainerFixture } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import { routeApp } from "../../routeApp";

test("API purge proof retains an old group-only citation and sync rejects a purged document", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const groupedChild = await createChildContainerFixture({
    parent: root,
    signer: owner,
  });
  const grouped = await grantContainerThroughReadGroup({
    actor: owner,
    container: {
      bundle: await accessManifestFromContainerResponse(groupedChild.response),
      kekState: await kekStateFromContainerResponse(groupedChild.response),
      plaintextKek: groupedChild.plaintextKek,
    },
    parentKekState: root.kekState,
    parentPath: [root.bundle],
  });
  const later = await createChildContainerFixture({
    parent: root,
    signer: owner,
  });
  const created = await createDocument({ owner, root });
  let current = created;
  // The second link/unlink pair leaves the group's container cited only by
  // older document events, never by the terminal head or purge path.
  for (const child of [grouped.response, later.response]) {
    const linkRequest = await buildDocumentLinkRequest({
      child,
      createdDocument: current,
      owner,
      root,
    });
    const link = await routeApp.request(`/documents/${created.id}/link`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(linkRequest),
    });
    expect(link.status, await link.clone().text()).toBe(200);
    const linked: unknown = await link.json();
    if (!isDocumentLinkSetMutationResponse(linked))
      throw new Error("Expected document link");
    const unlinkRequest = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
    });
    const unlink = await routeApp.request(`/documents/${created.id}/unlink`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(unlinkRequest),
    });
    expect(unlink.status, await unlink.clone().text()).toBe(200);
    const unlinked: unknown = await unlink.json();
    if (!isDocumentLinkSetMutationResponse(unlinked))
      throw new Error("Expected document unlink");
    current = withDocumentMutationArtifacts(unlinkRequest, {
      ...unlinked,
      createdAt: created.createdAt,
    });
  }
  const purged = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: current.manifestHash,
    owner,
    root,
  });
  expect(purged.status, await purged.clone().text()).toBe(200);

  const apiClient = new ApiClient("http://purge-history.test");
  apiClient.setAuthToken(owner.token);
  const originalFetch = globalThis.fetch;
  const fetchHandler = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("http://purge-history.test/")
      ? Promise.resolve(
          routeApp.request(
            input instanceof URL ? input.toString() : input,
            init,
          ),
        )
      : originalFetch(input, init);
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchHandler, { preconnect: originalFetch.preconnect }),
  );
  try {
    const proof = await apiClient.getDocumentPurgeProof(created.id);
    if (!isDocumentPurgeProofResponse(proof))
      throw new Error("Expected API purge proof");
    expect(proof.documentManifestPredecessors).toHaveLength(4);
    expect(
      proof.policyEvidence.groups.some(
        (policy) => policy.head.principalId === grouped.groupId,
      ),
    ).toBe(true);
    const terminalCitations = Reflect.get(
      proof.documentManifest.event.event,
      "dependencyManifestHashes",
    );
    expect(Array.isArray(terminalCitations)).toBe(true);
    expect(terminalCitations).not.toContain(
      grouped.response.accessManifest.manifestHash,
    );
    const syncAfterPurge = await routeApp.request(
      `/documents/${created.id}/sync`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contentKeyEpoch: current.contentKeyBundle.contentKeyEpoch,
          expectedLinkSetManifestHash: current.manifestHash,
          expectedTargetHash: current.contentKeyBundle.targetHash,
          localVersionVector: null,
          outgoingUpdates: [],
          supportsPullPagination: true,
        }),
      },
    );
    expect(syncAfterPurge.status).toBe(404);
    const secondProof = await apiClient.getDocumentPurgeProof(created.id);
    expect(secondProof).toEqual(proof);
  } finally {
    fetchMock.mockRestore();
  }
}, 30_000);
