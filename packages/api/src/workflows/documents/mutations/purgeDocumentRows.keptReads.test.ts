import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import {
  createVerifiedDocumentLinkSetManifest,
  setupDocumentTargets,
  targetEnvelopes,
} from "../../../../test/helpers/documentContentKeyStoreFixtures";
import { CONTENT_KEY_COMMITMENT_FIXTURE } from "../../../../test/helpers/documentEnvelopeFixture";
import { lockAccessManifestHeadsForUpdate } from "../../../access/read/accessManifestStore";
import { getLatestDocumentContentKeyEpoch } from "../../../access/read/documentContentKeyStore";
import {
  assertDocumentKekTargetsCurrent,
  resolveCurrentDocumentKekTargets,
} from "../../../access/read/documentKekTargets";
import { storeVerifiedAccessManifestInTransaction } from "../../../access/write/accessManifestStore";
import { storeDocumentContentKeyBundle } from "../../../access/write/documentContentKeyStore";
import { deleteDocumentRows } from "./purgeDocumentRows";

test("a purge drops the latest epoch row its transaction kept", async () => {
  const { documentId } = await setupDocumentTargets(1);
  await db.insert(documents).values({
    createdByFingerprint: "purge-latest-epoch-fixture",
    id: documentId,
    updatedAt: new Date(),
  });
  const targets = await resolveCurrentDocumentKekTargets(documentId, db);
  await storeDocumentContentKeyBundle(
    {
      documentId,
      contentKeyCommitment: CONTENT_KEY_COMMITMENT_FIXTURE,
      contentKeyEpoch: 1,
      linkSetManifestHash: targets.linkSetManifestHash,
      targetHash: targets.documentKeyTargetHash,
      targets: targetEnvelopes(targets),
    },
    db,
  );

  await db.transaction(async (tx) => {
    // Under the exclusive head lock the latest epoch is read once and kept.
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const counter = { statements: 0 };
    const kept = await withDatabaseStatementCounter(counter, async () => [
      await getLatestDocumentContentKeyEpoch(documentId, tx),
      await getLatestDocumentContentKeyEpoch(documentId, tx),
    ]);
    expect(kept).toEqual([1, 1]);
    expect(counter.statements).toBe(1);

    await deleteDocumentRows({
      documentIds: [documentId],
      executor: tx,
      headsLocked: true,
      orphanedBlobIds: [],
      retainAccessHistory: false,
    });
    // The purge deleted the document's epochs, and the next read says so.
    expect(await getLatestDocumentContentKeyEpoch(documentId, tx)).toBeNull();
  });
});

test("a purge drops the head and links its transaction's manifest store kept", async () => {
  const fixture = await setupDocumentTargets(1);
  const { documentId } = fixture;
  await db.insert(documents).values({
    createdByFingerprint: "purge-kept-head-fixture",
    id: documentId,
    updatedAt: new Date(),
  });
  // The document's next link-set manifest, stored below by the transaction.
  const successor = await createVerifiedDocumentLinkSetManifest({
    containerManifestHashes: [fixture.firstContainer.manifestHash],
    documentId,
    epoch: 2,
    linkedContainerIds: [fixture.firstContainerId],
    organizationId: fixture.organizationId,
    previousManifestHash: fixture.documentManifest.manifestHash,
  });

  await db.transaction(async (tx) => {
    const { documentKeyTargetHash: expectedTargetHash } =
      await resolveCurrentDocumentKekTargets(documentId, tx);
    const resolveFromKept = () =>
      assertDocumentKekTargetsCurrent(
        { documentId, expectedTargetHash, useStoredLinkSetHead: true },
        tx,
      );
    const statementsOf = async (work: () => Promise<unknown>) => {
      const counter = { statements: 0 };
      await withDatabaseStatementCounter(counter, work);
      return counter.statements;
    };

    // Nothing is kept of a head this transaction did not store.
    const read = await statementsOf(resolveFromKept);
    await storeVerifiedAccessManifestInTransaction(
      { verifiedManifest: successor },
      tx,
    );
    expect(await statementsOf(resolveFromKept)).toBe(read - 1);
    expect((await resolveFromKept()).linkSetManifestHash).toBe(
      successor.manifestHash,
    );

    await deleteDocumentRows({
      documentIds: [documentId],
      executor: tx,
      headsLocked: true,
      orphanedBlobIds: [],
      retainAccessHistory: false,
    });
    // The head is gone, and resolving says so instead of using the kept one.
    await expect(resolveFromKept()).rejects.toThrow(
      "Document link-set manifest head missing",
    );
  });
});
