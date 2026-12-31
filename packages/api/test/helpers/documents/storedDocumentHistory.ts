import { db } from "@tearleads/api-shared/postgres";
import type { VerifiedDocumentLinkSetManifest } from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { storeVerifiedAccessManifest } from "../../../src/access/write/accessManifestStore";
import { registerUser } from "../registerUser";

export async function signedDocumentHistory(length: number) {
  const user = createTestUser();
  await registerUser(user);
  const organizationId = crypto.randomUUID();
  const root = await createContainerManifestFixture({
    containerId: crypto.randomUUID(),
    containerKeyEpochId: crypto.randomUUID(),
    organizationId,
    directGrants: [
      { subjectType: "user", subjectId: user.userId, accessLevel: "admin" },
    ],
    signer: user.signing,
    signerUserId: user.userId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: root }, db);
  const containers = await Promise.all(
    [0, 1].map(async () => {
      const container = await createContainerManifestFixture({
        containerId: crypto.randomUUID(),
        containerKeyEpochId: crypto.randomUUID(),
        organizationId,
        parentContainerId: root.state.containerId,
        parentManifestHash: root.manifestHash,
        directGrants: [
          { subjectType: "user", subjectId: user.userId, accessLevel: "admin" },
        ],
        signer: user.signing,
        signerUserId: user.userId,
      });
      await storeVerifiedAccessManifest({ verifiedManifest: container }, db);
      return container;
    }),
  );
  const [first, second] = containers;
  if (!first || !second) throw new Error("Missing document containers");
  const documentId = crypto.randomUUID();
  let head: VerifiedDocumentLinkSetManifest | undefined;
  for (let epoch = 1; epoch <= length; epoch += 1) {
    const target = epoch === 1 ? first : second;
    const event = await createVerifiedDocumentAccessEvent({
      body: {
        eventType:
          epoch === 1 || epoch % 2 === 0 ? "document.link" : "document.unlink",
        blobRewraps: [],
        containerId: target.state.containerId,
        containerManifestHash: target.manifestHash,
      },
      dependencyManifestHashes: (epoch === 1
        ? [root, first]
        : [root, ...containers]
      ).map((container) => container.manifestHash),
      objectId: documentId,
      organizationId,
      previousManifestHash: head?.manifestHash ?? null,
      signer: user.signing,
      signerUserId: user.userId,
    });
    head = await createDocumentLinkSetManifestFixture({
      documentId,
      event,
      epoch,
      organizationId,
      previousManifestHash: head?.manifestHash ?? null,
      linkedContainerIds: (epoch % 2 === 0 ? containers : [first]).map(
        (container) => container.state.containerId,
      ),
    });
    await storeVerifiedAccessManifest({ verifiedManifest: head }, db);
  }
  if (!head) throw new Error("Missing document head");
  return head;
}
