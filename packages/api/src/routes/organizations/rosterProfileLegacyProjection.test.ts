import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  isDocumentLinkSetMutationResponse,
  isOrganizationReadModelResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { postDocumentPurge } from "../../../test/helpers/documentPurge";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { loadOrganizationReadModelSnapshot } from "../../../test/helpers/organizationReadModel";
import {
  insertRosterProfileContainer,
  stampRosterProfileContainer,
  storeRosterProfileDocumentId,
} from "../../../test/helpers/organizationRosterProfile";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

const legacyPointerCases: ReadonlyArray<
  readonly [
    string,
    (input: {
      readonly actor: TestUser;
      readonly organizationId: string;
    }) => Promise<readonly string[]>,
  ]
> = [
  [
    "directory snapshots filter a legacy out-of-roster profile pointer",
    async ({ actor }) => [actor.rootContainerId],
  ],
  [
    "directory snapshots filter a legacy multiply-linked profile pointer",
    async (input) => [
      await insertRosterProfileContainer(input),
      input.actor.rootContainerId,
    ],
  ],
];

for (const [name, profileContainerIds] of legacyPointerCases) {
  test(name, async () => {
    const actor = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(actor);
    const legacyProfile = await createCurrentDocumentProjection({
      containerIds: await profileContainerIds({ actor, organizationId }),
      createdByFingerprint: actor.fingerprint,
      organizationId,
    });
    await storeRosterProfileDocumentId({
      organizationId,
      profileDocumentId: legacyProfile.id,
      userId: actor.userId,
    });

    const snapshot = await loadOrganizationReadModelSnapshot(
      actor,
      organizationId,
    );

    expect(snapshot.lanes.directory.users[0]?.profileDocumentId).toBeNull();
  });
}

test("repairing a legacy profile link set emits a directory upsert", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const root = await bootstrapRoot(actor);
  await stampRosterProfileContainer({
    containerId: root.kekState.containerId,
    organizationId,
  });
  const extraContainer = await createChildContainer({
    parent: root,
    signer: actor,
  });
  const profile = await createDocument({ owner: actor, root });
  const linkRequest = await buildDocumentLinkRequest({
    child: extraContainer,
    createdDocument: profile,
    owner: actor,
    root,
  });
  const linkResponse = await postJson({
    path: `/documents/${profile.id}/link`,
    request: linkRequest,
    token: actor.token,
  });
  const linked = await linkResponse.json();
  invariant(
    linkResponse.ok && isDocumentLinkSetMutationResponse(linked),
    "expected linked document",
  );
  await storeRosterProfileDocumentId({
    organizationId,
    profileDocumentId: profile.id,
    userId: actor.userId,
  });
  const snapshot = await loadOrganizationReadModelSnapshot(
    actor,
    organizationId,
  );
  expect(snapshot.lanes.directory.users[0]?.profileDocumentId).toBeNull();

  const unlinkResponse = await postJson({
    path: `/documents/${profile.id}/unlink`,
    request: await buildDocumentUnlinkRequest({
      child: extraContainer,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner: actor,
      root,
    }),
    token: actor.token,
  });
  expect(unlinkResponse.status).toBe(200);
  const deltaResponse = await routeApp.request(
    `/organizations/${organizationId}/read-model?${new URLSearchParams({
      cursor: snapshot.nextCursor,
    }).toString()}`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
  const delta = await deltaResponse.json();
  invariant(
    deltaResponse.ok &&
      isOrganizationReadModelResponse(delta) &&
      delta.mode === "delta",
    "expected organization read-model delta",
  );
  expect(delta.lanes.directory?.users[0]?.profileDocumentId).toBe(profile.id);
});

test("a purged document ID with a legacy roster pointer cannot be recreated", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const root = await bootstrapRoot(actor);
  const documentId = crypto.randomUUID();
  const firstCreateRequest = await createDocumentRequest({
    documentId,
    owner: actor,
    root,
  });
  const firstCreate = await postJson({
    path: "/documents",
    request: firstCreateRequest,
    token: actor.token,
  });
  expect(firstCreate.status).toBe(200);
  const purge = await postDocumentPurge({
    documentId,
    documentManifestHash: firstCreateRequest.expectedManifestHash,
    owner: actor,
    root,
  });
  expect(purge.status).toBe(200);
  await storeRosterProfileDocumentId({
    organizationId,
    profileDocumentId: documentId,
    userId: actor.userId,
  });

  const otherOwner = createTestUser();
  await registerAndAuthenticateWithOrganization(otherOwner);
  const otherRoot = await bootstrapRoot(otherOwner);
  const recreate = await postJson({
    path: "/documents",
    request: await createDocumentRequest({
      documentId,
      owner: otherOwner,
      root: otherRoot,
    }),
    token: otherOwner.token,
  });

  expect(recreate.status).toBe(409);
  expect(await recreate.json()).toEqual({
    error: "Bound roster profile document IDs cannot be recreated",
  });
  const recreatedRows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, documentId));
  expect(recreatedRows).toEqual([]);
});
