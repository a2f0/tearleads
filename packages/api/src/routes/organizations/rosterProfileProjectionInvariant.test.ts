import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import { postDocumentPurge } from "../../../test/helpers/documents/documentPurge";
import {
  bootstrapRoot,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { loadOrganizationReadModelSnapshot } from "../../../test/helpers/organizations/organizationReadModel";
import {
  insertRosterProfileContainer,
  storeRosterProfileDocumentId,
} from "../../../test/helpers/organizations/organizationRosterProfile";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

const invalidPointerCases: ReadonlyArray<
  readonly [
    string,
    (input: {
      readonly actor: TestUser;
      readonly organizationId: string;
    }) => Promise<readonly string[]>,
  ]
> = [
  [
    "directory snapshots filter an out-of-roster profile pointer",
    async ({ actor }) => [actor.rootContainerId],
  ],
  [
    "directory snapshots filter a multiply-linked profile pointer",
    async (input) => [
      await insertRosterProfileContainer(input),
      input.actor.rootContainerId,
    ],
  ],
];

for (const [name, profileContainerIds] of invalidPointerCases) {
  test(name, async () => {
    const actor = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(actor);
    const invalidProfile = await createCurrentDocumentProjection({
      containerIds: await profileContainerIds({ actor, organizationId }),
      createdByFingerprint: actor.fingerprint,
      organizationId,
    });
    await storeRosterProfileDocumentId({
      organizationId,
      profileDocumentId: invalidProfile.id,
      userId: actor.userId,
    });

    const snapshot = await loadOrganizationReadModelSnapshot(
      actor,
      organizationId,
    );

    expect(snapshot.lanes.directory.users[0]?.profileDocumentId).toBeNull();
  });
}

test("a purged document ID bound to a roster pointer cannot be recreated", async () => {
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
