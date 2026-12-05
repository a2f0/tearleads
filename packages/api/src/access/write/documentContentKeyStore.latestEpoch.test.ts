import { expect, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documents,
} from "@tearleads/api-shared/schema";
import {
  computeDocumentContentKeyBundleHash,
  makeVerifiedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import { eq, getTableColumns } from "drizzle-orm";
import {
  setupDocumentTargets,
  signedDocumentContentKeyBundleInput,
  targetEnvelopes,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { failNextStatement } from "../../../test/helpers/documentCreateTouchFixture";
import { lockAccessManifestHeadsForUpdate } from "../read/accessManifestStore";
import { resolveCurrentDocumentKekTargets } from "../read/documentKekTargets";
import { loadLatestDocumentContentKeyEpochRow } from "../shared/internal/documentContentKeyBundleReads";
import { firstDocumentContentKeyEpochSelection } from "../shared/internal/documentContentKeyBundleWrites";
import {
  requireAndRefreshCurrentDocumentContentKeyBundle,
  storeDocumentContentKeyBundle,
  storeDocumentContentKeyBundleInTransaction,
} from "./documentContentKeyStore";

const staleHashes = {
  linkSetManifestHash: "0".repeat(64),
  targetHash: "1".repeat(64),
};

/** A document row with its first bundle stored, as a committed create leaves it. */
async function storedBundleFixture() {
  const { documentId } = await setupDocumentTargets(2);
  await db.insert(documents).values({
    createdByFingerprint: "latest-epoch-fixture",
    id: documentId,
    updatedAt: new Date(),
  });
  const targets = await resolveCurrentDocumentKekTargets(documentId, db);
  const input = await signedDocumentContentKeyBundleInput({
    contentKeyEpoch: 1,
    documentId,
    resolvedTargets: targets,
    targets: targetEnvelopes(targets),
  });
  await storeDocumentContentKeyBundle(input, db);
  const currentHashes = {
    linkSetManifestHash: input.linkSetManifestHash,
    targetHash: input.targetHash,
  };
  return { currentHashes, documentId, input };
}

/** Leave the stored epoch's metadata behind the current targets. */
async function makeStoredMetadataStale(documentId: string) {
  await db
    .update(documentContentKeyEpochs)
    .set(staleHashes)
    .where(eq(documentContentKeyEpochs.documentId, documentId));
}

/**
 * Run `write` in a transaction that holds the document head for update and
 * has already read, and so keeps, the latest epoch row; then read it again.
 */
async function latestRowAfter(
  documentId: string,
  write: (tx: DatabaseTransaction) => Promise<unknown>,
) {
  return db.transaction(async (tx) => {
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const before = await loadLatestDocumentContentKeyEpochRow(documentId, tx);
    const counter = { statements: 0 };
    await withDatabaseStatementCounter(counter, () =>
      loadLatestDocumentContentKeyEpochRow(documentId, tx),
    );
    expect(counter.statements).toBe(0);
    await write(tx);
    return {
      after: await loadLatestDocumentContentKeyEpochRow(documentId, tx),
      before,
    };
  });
}

test("a same-epoch metadata refresh drops the kept latest epoch row", async () => {
  const { currentHashes, documentId, input } = await storedBundleFixture();
  await makeStoredMetadataStale(documentId);
  // The same targets at the stored epoch: only the epoch row's hashes change.
  const { after, before } = await latestRowAfter(documentId, (tx) =>
    storeDocumentContentKeyBundleInTransaction(input, tx),
  );
  expect(before).toMatchObject(staleHashes);
  expect(after).toMatchObject({ ...currentHashes, contentKeyEpoch: 1 });
});

test("carrying a stored epoch forward drops the kept latest epoch row", async () => {
  const { currentHashes, documentId } = await storedBundleFixture();
  await makeStoredMetadataStale(documentId);
  const { after, before } = await latestRowAfter(documentId, (tx) =>
    requireAndRefreshCurrentDocumentContentKeyBundle({
      contentKeyEpoch: 1,
      documentId,
      executor: tx,
      expectedLinkSetManifestHash: currentHashes.linkSetManifestHash,
      expectedTargetHash: currentHashes.targetHash,
    }),
  );
  expect(before).toMatchObject(staleHashes);
  expect(after).toMatchObject({ ...currentHashes, contentKeyEpoch: 1 });
});

test("a failed latest epoch read is not kept", async () => {
  const { documentId } = await storedBundleFixture();
  await db.transaction(async (tx) => {
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const restore = failNextStatement(
      (sql) =>
        sql.includes('from "document_content_key_epochs"') &&
        sql.includes("order by"),
      "latest epoch read failed",
    );
    try {
      await expect(
        loadLatestDocumentContentKeyEpochRow(documentId, tx),
      ).rejects.toThrow("latest epoch read failed");
    } finally {
      restore();
    }
    // The next reader selects, and its row is the one kept.
    const counter = { statements: 0 };
    const rows = await withDatabaseStatementCounter(counter, async () => [
      await loadLatestDocumentContentKeyEpochRow(documentId, tx),
      await loadLatestDocumentContentKeyEpochRow(documentId, tx),
    ]);
    expect(rows.map((row) => row?.contentKeyEpoch)).toEqual([1, 1]);
    expect(counter.statements).toBe(1);
  });
});

test("the first-epoch insert selects every epoch column in the table's order", async () => {
  const { input } = await storedBundleFixture();
  const signedBundle = input.signedBundle;
  if (!signedBundle) throw new Error("Expected signedBundle");
  const preparation = {
    kind: "first" as const,
    predecessorBridge: null,
    sealedKeyring: null,
    verifiedBundle: makeVerifiedDocumentContentKeyBundle({
      bundle: signedBundle,
      bundleHash: await computeDocumentContentKeyBundleHash(signedBundle),
    }),
  };
  // An insert from a select has no column list of its own. A column added to
  // the table belongs in the selection at the same position.
  expect(
    Object.keys(firstDocumentContentKeyEpochSelection(input, preparation)),
  ).toEqual(Object.keys(getTableColumns(documentContentKeyEpochs)));
});

test("a reader's change to the kept latest epoch row does not reach the next reader", async () => {
  const { currentHashes, documentId } = await storedBundleFixture();
  await db.transaction(async (tx) => {
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const first = await loadLatestDocumentContentKeyEpochRow(documentId, tx);
    if (!first) throw new Error("Expected a latest epoch row");
    first.contentKeyEpoch = 99;
    first.targetHash = "changed by a caller";
    const counter = { statements: 0 };
    const second = await withDatabaseStatementCounter(counter, () =>
      loadLatestDocumentContentKeyEpochRow(documentId, tx),
    );
    expect(counter.statements).toBe(0);
    expect(second).toMatchObject({ ...currentHashes, contentKeyEpoch: 1 });
  });
});
