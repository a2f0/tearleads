import { test } from "bun:test";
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
import { shareRoot } from "../../test/helpers/blobs/staleBundleHealKit";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  registeredRoot,
  registeredRootDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../test/helpers/registerUser";
import { expectIntegrityConflictItem } from "../../test/helpers/routes/writerProjectionFixtures";
import {
  expectServedContainerProjection,
  expectServedDocumentProjection,
  queryContainerProjectionItem,
  queryDocumentProjectionItem,
} from "../../test/helpers/servedWriterProjection";

test("container projection rejects a database-injected user grant", async () => {
  const { owner, root } = await registeredRoot();
  const outsider = createTestUser();
  await registerUser(outsider);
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

  expectIntegrityConflictItem(
    await queryContainerProjectionItem(root.kekState.containerId, owner.token),
  );
});

test("document projection rejects a database-injected link", async () => {
  const { created, owner, root } = await registeredRootDocument();

  await db
    .update(accessManifests)
    .set({
      state: {
        ...created.accessManifest.state,
        linkedContainerIds: [root.kekState.containerId, crypto.randomUUID()],
      } as KeyingCanonicalJson,
    })
    .where(eq(accessManifests.manifestHash, created.manifestHash));

  expectIntegrityConflictItem(
    await queryDocumentProjectionItem(created.id, owner.token),
  );
});

test("container projection maps a tampered principal policy to 409", async () => {
  const { owner, root } = await registeredRoot();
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

  expectIntegrityConflictItem(
    await queryContainerProjectionItem(root.kekState.containerId, owner.token),
  );
});

test("container projection rejects a signer key edit after caching", async () => {
  const { owner, root } = await registeredRoot();

  await expectServedContainerProjection(root.kekState.containerId, owner.token);

  const replacementSigner = createTestUser();
  await db
    .update(users)
    .set({
      signingPublicKey: bytesToBase64(
        replacementSigner.signing.signingPublicKey,
      ),
    })
    .where(eq(users.id, owner.userId));

  expectIntegrityConflictItem(
    await queryContainerProjectionItem(root.kekState.containerId, owner.token),
  );
});

test("document projection rejects a stored event signature edit", async () => {
  const { created, owner } = await registeredRootDocument();

  await expectServedDocumentProjection(created.id, owner.token);

  await db
    .update(accessEvents)
    .set({ signature: "tampered-signature" })
    .where(eq(accessEvents.eventHash, created.accessManifest.event.eventHash));

  expectIntegrityConflictItem(
    await queryDocumentProjectionItem(created.id, owner.token),
  );
});

test("child projection accepts a historical parent pin after parent share", async () => {
  const { owner, root } = await registeredRoot();
  const recipient = createTestUser();
  await registerUser(recipient);
  const child = await createChildContainer({ parent: root, signer: owner });
  await shareRoot({ owner, recipient, root });

  await expectServedContainerProjection(child.containerId, owner.token);
});
