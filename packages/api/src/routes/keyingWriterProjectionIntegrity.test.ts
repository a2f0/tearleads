import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifests,
  principalMembershipProjection,
  users,
} from "@tearleads/api-shared/schema";
import type {
  ContainerAccessManifestState,
  KeyingCanonicalJson,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { authenticate } from "../../test/helpers/authenticate";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  buildRootGrantRequest,
  createDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  decodeServedContainerProjectionItem,
  decodeServedDocumentProjection,
  decodeServedDocumentProjectionItem,
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../test/helpers/servedWriterProjection";
import { routeApp } from "../routeApp";

async function expectContainerIntegrityConflict(
  response: Response,
): Promise<void> {
  expect(response.status).toBe(200);
  expect(
    decodeServedContainerProjectionItem(await response.json()),
  ).toMatchObject({
    failure: expect.objectContaining({
      error: expect.stringContaining("failed integrity verification"),
      status: 409,
    }),
  });
}

async function expectDocumentIntegrityConflict(
  response: Response,
): Promise<void> {
  expect(response.status).toBe(200);
  expect(
    decodeServedDocumentProjectionItem(await response.json()),
  ).toMatchObject({
    failure: expect.objectContaining({
      error: expect.stringContaining("failed integrity verification"),
      status: 409,
    }),
  });
}

test("container projection rejects a database-injected user grant", async () => {
  const owner = createTestUser();
  const outsider = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(outsider);
  const root = await bootstrapRoot(owner);
  const state = root.bundle.state as unknown as ContainerAccessManifestState;

  await db
    .update(accessManifests)
    .set({
      state: {
        ...state,
        directGrants: [
          ...state.directGrants,
          {
            accessLevel: "admin",
            subjectId: outsider.userId,
            subjectType: "user",
          },
        ],
      } as unknown as KeyingCanonicalJson,
    })
    .where(eq(accessManifests.manifestHash, root.bundle.manifestHash));

  const response = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );

  await expectContainerIntegrityConflict(response);
});

test("document projection rejects a database-injected link", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });

  await db
    .update(accessManifests)
    .set({
      state: {
        ...created.accessManifest.state,
        linkedContainerIds: [root.kekState.containerId, crypto.randomUUID()],
      } as KeyingCanonicalJson,
    })
    .where(eq(accessManifests.manifestHash, created.manifestHash));

  const response = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );

  await expectDocumentIntegrityConflict(response);
});

test("container projection maps a tampered principal policy to 409", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const state = root.bundle.state as unknown as ContainerAccessManifestState;
  const referencedGroup = state.referencedPrincipalHeads.find(
    (reference) => reference.principalType === "group",
  );
  if (!referencedGroup) {
    throw new Error("expected a referenced group policy");
  }

  await db
    .update(principalMembershipProjection)
    .set({ role: "member" })
    .where(
      eq(
        principalMembershipProjection.principalId,
        referencedGroup.principalId,
      ),
    );

  const response = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );

  await expectContainerIntegrityConflict(response);
});

test("container projection rejects a signer key edit after caching", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);

  const verifiedResponse = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );
  expect(verifiedResponse.status).toBe(200);
  decodeServedContainerProjection(await verifiedResponse.json());

  const replacementSigner = createTestUser();
  await db
    .update(users)
    .set({
      signingPublicKey: bytesToBase64(
        replacementSigner.signing.signingPublicKey,
      ),
    })
    .where(eq(users.id, owner.userId));

  const response = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );
  await expectContainerIntegrityConflict(response);
});

test("document projection rejects a stored event signature edit", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });

  const verifiedResponse = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(verifiedResponse.status).toBe(200);
  decodeServedDocumentProjection(await verifiedResponse.json());

  await db
    .update(accessEvents)
    .set({ signature: "tampered-signature" })
    .where(eq(accessEvents.eventHash, created.accessManifest.event.eventHash));

  const response = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  await expectDocumentIntegrityConflict(response);
});

test("child projection accepts a historical parent pin after parent share", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(recipient);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const request = await buildRootGrantRequest({
    previous: root.bundle,
    previousKekState: root.kekState,
    recipient,
    signer: owner,
  });

  const shareResponse = await routeApp.request(
    `/containers/${root.kekState.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    },
  );
  expect(shareResponse.status).toBe(200);

  const projectionResponse = await queryContainerWriterProjectionRequest(
    child.containerId,
    owner.token,
  );
  expect(projectionResponse.status).toBe(200);
  decodeServedContainerProjection(await projectionResponse.json());
});
