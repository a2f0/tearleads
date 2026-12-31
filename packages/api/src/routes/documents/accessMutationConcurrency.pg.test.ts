import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { organizationReadModelHeads } from "@tearleads/api-shared/schema";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containers/containerRekey";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  queueContendersBehindLock,
} from "../../../test/helpers/documents/concurrencyFixtures";
import { buildDocumentLinkRequest } from "../../../test/helpers/documents/documentLinkMutation";
import {
  expectStoredUpdateAbsent,
  postContainerRoute,
  postDocumentRoute,
  readStoredAccessManifestHeadHash,
} from "../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  buildRootGrantRequest,
  createDocument,
  kekStateFromContainerResponse,
  loadPrincipalPoliciesForContainerPath,
  registeredRoot,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "../../../test/helpers/keyingWriterProjectionRevoke";
import { queueBehindAccessManifestHead } from "../../../test/helpers/postgresConcurrency";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { runStartOrganizationTrialWorkflow } from "../../workflows/billing/organizationBilling";

async function loadRootFixture(input: {
  readonly ownerToken: string;
  readonly rootContainerId: string;
}): Promise<StoredRootFixture> {
  const response = await queryContainerWriterProjectionRequest(
    input.rootContainerId,
    input.ownerToken,
  );
  const value = decodeServedContainerProjection(await response.json());
  if (!response.ok || !isContainerWriterProjectionResponse(value)) {
    throw new Error("Expected a root container writer projection");
  }
  const bundle = value.path[0];
  const kekState = value.containerKeks[0];
  if (!bundle || !kekState || value.path.length !== 1) {
    throw new Error("Expected a one-segment root projection");
  }
  return {
    bundle,
    kekState: kekState as unknown as StoredRootFixture["kekState"],
    principalPolicies: await loadPrincipalPoliciesForContainerPath([bundle]),
  };
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind revocation cannot commit stale access",
  async () => {
    const { owner, root } = await registeredRoot();
    const member = await registeredUser();
    const shareRequest = await buildRootGrantRequest({
      previous: root.bundle,
      previousKekState: root.kekState,
      recipient: member,
      signer: owner,
    });
    const shareResponse = await postContainerRoute(
      owner.token,
      root.kekState.containerId,
      "share",
      shareRequest,
    );
    expect(shareResponse.status).toBe(200);
    const sharedResponse =
      (await shareResponse.json()) as ContainerMutationResponse;
    const sharedRoot: StoredRootFixture = {
      bundle: await accessManifestFromContainerResponse(sharedResponse),
      kekState: await kekStateFromContainerResponse(sharedResponse),
      principalPolicies: root.principalPolicies,
    };
    const created = await createDocument({ owner, root: sharedRoot });
    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({
        created,
        owner: member,
        root: sharedRoot,
      });
    const revokeRequest = await buildRootRevokeRequest({
      previous: sharedRoot.bundle,
      previousKekState: sharedRoot.kekState,
      revokedUser: member,
      signer: owner,
    });

    const [revokeResponse, writeResponse] = await queueBehindAccessManifestHead(
      {
        objectId: sharedRoot.kekState.containerId,
        objectKind: "container",
        requests: [
          () =>
            postContainerRoute(
              owner.token,
              sharedRoot.kekState.containerId,
              "revoke",
              revokeRequest,
            ),
          () =>
            postDocumentRoute(member.token, created.id, "sync", writeRequest),
        ],
      },
    );
    expect(revokeResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(403);
    expect(await writeResponse?.json()).toEqual({ error: "Forbidden" });
    await expectStoredUpdateAbsent(updateId);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "opposing cross-organization rekey plus link plans cannot deadlock",
  async () => {
    const { owner, root: firstRoot } = await registeredRoot();
    const secondOrganization = await createOrganizationRequestBody(owner);
    const createResponse = await submitCreateOrganization(
      owner,
      secondOrganization,
    );
    expect(createResponse.status).toBe(200);
    await runStartOrganizationTrialWorkflow(
      db,
      secondOrganization.organizationId,
      owner.userId,
    );
    const secondRoot = await loadRootFixture({
      ownerToken: owner.token,
      rootContainerId: secondOrganization.rootContainerId,
    });
    const [firstChild, secondChild] = await Promise.all([
      createChildContainer({ parent: firstRoot, signer: owner }),
      createChildContainer({ parent: secondRoot, signer: owner }),
    ]);
    const [firstDocument, secondDocument] = await Promise.all([
      createDocument({ owner, root: firstRoot }),
      createDocument({ owner, root: secondRoot }),
    ]);
    const [firstLink, secondLink, firstRekey, secondRekey] = await Promise.all([
      buildDocumentLinkRequest({
        child: firstChild,
        createdDocument: firstDocument,
        owner,
        root: firstRoot,
      }),
      buildDocumentLinkRequest({
        child: secondChild,
        createdDocument: secondDocument,
        owner,
        root: secondRoot,
      }),
      buildRootContainerRekeyMutation({ previous: firstRoot, signer: owner }),
      buildRootContainerRekeyMutation({ previous: secondRoot, signer: owner }),
    ]);
    firstLink.containerRekeys = [secondRekey.request];
    secondLink.containerRekeys = [firstRekey.request];

    const firstOrganizationId = asVerifiedContainerManifest(firstRoot.bundle)
      .state.organizationId;
    const lockedOrganizationId = [
      firstOrganizationId,
      secondOrganization.organizationId,
    ].sort()[0];
    if (!lockedOrganizationId) {
      throw new Error("Expected an organization lock target");
    }
    const responses = await queueContendersBehindLock({
      acquire: async (tx) => {
        await tx
          .select({ organizationId: organizationReadModelHeads.organizationId })
          .from(organizationReadModelHeads)
          .where(
            eq(organizationReadModelHeads.organizationId, lockedOrganizationId),
          )
          .for("update");
      },
      contenders: [
        () =>
          postDocumentRoute(owner.token, firstDocument.id, "link", firstLink),
        () =>
          postDocumentRoute(owner.token, secondDocument.id, "link", secondLink),
      ],
      queryFragment: "organization_read_model_heads",
    });
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a document write queued behind a link-set change fails stale",
  async () => {
    const { owner, root } = await registeredRoot();
    const child = await createChildContainer({ parent: root, signer: owner });
    const created = await createDocument({ owner, root });
    const linkRequest = await buildDocumentLinkRequest({
      child,
      createdDocument: created,
      owner,
      root,
    });
    const { request: writeRequest, updateId } =
      await createSignedDocumentSyncRequest({ created, owner, root });

    const [linkResponse, writeResponse] = await queueBehindAccessManifestHead({
      objectId: created.id,
      objectKind: "document",
      requests: [
        () => postDocumentRoute(owner.token, created.id, "link", linkRequest),
        () => postDocumentRoute(owner.token, created.id, "sync", writeRequest),
      ],
    });
    expect(linkResponse?.status).toBe(200);
    expect(writeResponse?.status).toBe(409);
    expect(await writeResponse?.json()).toEqual({
      code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
      error: "Document manifest is stale",
    });
    await expectStoredUpdateAbsent(updateId);
    expect(await readStoredAccessManifestHeadHash("document", created.id)).toBe(
      linkRequest.expectedManifestHash,
    );
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
