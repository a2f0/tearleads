import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { isDocumentPurgeProofResponse } from "@tearleads/validators/response";
import { grantContainerThroughReadGroup } from "../../../../test/helpers/containers/containerGroupGrant";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
} from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentPurge } from "../../../../test/helpers/documents/documentPurge";
import { buildDocumentPullSyncRequest } from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainerFixture } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { recoverRegisteredRootKek } from "../../../../test/helpers/registeredRootKek";
import { routeApp } from "../../../routeApp";

test("API purge proof retains an old group-only citation and sync rejects a purged document", async () => {
  const { owner, root: initialRoot } = await registeredRoot();
  const root = await recoverRegisteredRootKek({ owner, root: initialRoot });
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
    const linked = await commitDocumentLinkSet({
      documentId: created.id,
      operation: "link",
      owner,
      request: linkRequest,
    });
    const unlinkRequest = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
    });
    const unlinked = await commitDocumentLinkSet({
      documentId: created.id,
      operation: "unlink",
      owner,
      request: unlinkRequest,
    });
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
    const syncAfterPurge = await postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      buildDocumentPullSyncRequest({
        contentKeyEpoch: current.contentKeyBundle.contentKeyEpoch,
        id: created.id,
        manifestHash: current.manifestHash,
        targetHash: current.contentKeyBundle.targetHash,
      }),
    );
    expect(syncAfterPurge.status).toBe(404);
    const secondProof = await apiClient.getDocumentPurgeProof(created.id);
    expect(secondProof).toEqual(proof);
  } finally {
    fetchMock.mockRestore();
  }
}, 30_000);
