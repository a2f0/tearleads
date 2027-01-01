import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import {
  createVerifiedContainerManifest,
  setupDocumentTargets,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { storeVerifiedAccessManifest } from "../write/accessManifestStore";
import {
  assertDocumentKekTargetsCurrent,
  resolveCurrentDocumentKekTargets,
} from "./documentKekTargets";

test("assertDocumentKekTargetsCurrent rejects stale target hashes", async () => {
  const { documentId, firstContainer, firstContainerId, organizationId } =
    await setupDocumentTargets(1);
  const oldTargets = await resolveCurrentDocumentKekTargets(documentId, db);
  const nextContainerManifest = await createVerifiedContainerManifest({
    containerId: firstContainerId,
    epoch: 2,
    organizationId,
    previousManifestHash: firstContainer.manifestHash,
    salt: "next",
  });
  await storeVerifiedAccessManifest(
    {
      verifiedManifest: nextContainerManifest,
    },
    db,
  );

  await expect(
    assertDocumentKekTargetsCurrent(
      {
        documentId,
        expectedTargetHash: oldTargets.documentKeyTargetHash,
      },
      db,
    ),
  ).rejects.toMatchObject({
    message: "Document KEK targets are stale",
    status: 409,
    code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
  });
});
