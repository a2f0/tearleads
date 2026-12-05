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
import { computeDocumentContentKeyBundleHash } from "@tearleads/crypto";
import { asc, eq } from "drizzle-orm";
import {
  createVerifiedContainerManifest,
  createVerifiedDocumentLinkSetManifest,
  insertContainerKeyEpoch,
  signedDocumentContentKeyBundleInput,
  targetEnvelopes,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { traceDocumentCreate } from "../../../test/helpers/documentCreateTouchFixture";
import { fixtureDocumentContentKeyCommitment } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";
import {
  lockAccessManifestHeadsForShare,
  lockAccessManifestHeadsForUpdate,
} from "../read/accessManifestStore";
import {
  getDocumentContentKeyBundle,
  getLatestDocumentContentKeyEpoch,
} from "../read/documentContentKeyStore";
import {
  assertDocumentKekTargetsCurrent,
  resolveCurrentDocumentKekTargets,
} from "../read/documentKekTargets";
import { getCurrentDocumentHeadWithLinks } from "../shared/internal/accessManifestHeadReads";
import { storedDocumentHeadWithLinks } from "../shared/internal/accessManifestStore";
import {
  storeVerifiedAccessManifest,
  storeVerifiedAccessManifestInTransaction,
} from "./accessManifestStore";
import {
  forgetLatestDocumentContentKeyEpochs,
  storeDocumentContentKeyBundleInTransaction,
} from "./documentContentKeyStore";

/** Two stored containers and the unstored link-set manifest of a new document. */
async function newDocumentFixture() {
  const organizationId = crypto.randomUUID();
  const documentId = crypto.randomUUID();
  const containerIds = [crypto.randomUUID(), crypto.randomUUID()];
  const containerManifestHashes: string[] = [];
  for (const containerId of containerIds) {
    const container = await createVerifiedContainerManifest({
      containerId,
      organizationId,
      salt: containerId,
    });
    await storeVerifiedAccessManifest({ verifiedManifest: container }, db);
    await insertContainerKeyEpoch({
      containerId,
      keyEpochId: `${containerId}:key-epoch-1`,
      manifestHash: container.manifestHash,
    });
    containerManifestHashes.push(container.manifestHash);
  }
  const manifest = await createVerifiedDocumentLinkSetManifest({
    containerManifestHashes,
    documentId,
    linkedContainerIds: containerIds,
    organizationId,
  });
  return { documentId, manifest };
}

async function counted<T>(work: () => Promise<T>) {
  const counter = { statements: 0 };
  const result = await withDatabaseStatementCounter(counter, work);
  return { result, statements: counter.statements };
}

/** Store the manifest, then its first bundle as a create does or as any write does. */
async function storeFirstBundle(
  tx: DatabaseTransaction,
  fixture: Awaited<ReturnType<typeof newDocumentFixture>>,
  input: {
    readonly asCreate: boolean;
    readonly contentKeyCommitment?: string;
    readonly contentKeyEpoch?: number;
    readonly beforeBundle?: (
      targets: Awaited<ReturnType<typeof resolveCurrentDocumentKekTargets>>,
      storeInput: Awaited<
        ReturnType<typeof signedDocumentContentKeyBundleInput>
      >,
    ) => Promise<void>;
  },
) {
  const { documentId, manifest } = fixture;
  // A create inserts the document's row before it stores the manifest.
  if (input.asCreate) {
    await tx.insert(documents).values({
      createdByFingerprint: "created-bundle-fixture",
      id: documentId,
      updatedAt: new Date(),
    });
  }
  await storeVerifiedAccessManifestInTransaction(
    { verifiedManifest: manifest },
    tx,
  );
  const storedLinkSetHead = storedDocumentHeadWithLinks(tx, documentId);
  const targets = await resolveCurrentDocumentKekTargets(documentId, tx);
  // What resolving the KEK targets alone costs from the head and links kept.
  const { statements: targetStatements } = await counted(() =>
    assertDocumentKekTargetsCurrent(
      {
        documentId,
        expectedTargetHash: targets.documentKeyTargetHash,
        useStoredLinkSetHead: true,
      },
      tx,
    ),
  );
  const storeInput = await signedDocumentContentKeyBundleInput({
    ...(input.asCreate ? { carried: { kind: "identifierInserted" } } : {}),
    contentKeyCommitment: input.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch ?? 1,
    documentId,
    resolvedTargets: targets,
    targets: targetEnvelopes(targets),
  });
  await input.beforeBundle?.(targets, storeInput);
  const stored = await counted(() =>
    storeDocumentContentKeyBundleInTransaction(storeInput, tx),
  );
  return { ...stored, storedLinkSetHead, targetStatements, targets };
}

test("the head and links the manifest store kept are the ones a read returns", async () => {
  const fixture = await newDocumentFixture();
  const { documentId, manifest } = fixture;
  const store = (tx: DatabaseTransaction) =>
    storeVerifiedAccessManifestInTransaction(
      { verifiedManifest: manifest },
      tx,
    );
  /** Resolve the targets, asking for the kept head and links or not. */
  const resolve = async (
    executor: typeof db | DatabaseTransaction,
    useStoredLinkSetHead: boolean,
  ) => {
    const { documentKeyTargetHash: expectedTargetHash } =
      await resolveCurrentDocumentKekTargets(documentId, executor);
    return counted(() =>
      assertDocumentKekTargetsCurrent(
        { documentId, expectedTargetHash, useStoredLinkSetHead },
        executor,
      ),
    );
  };

  await db.transaction(async (tx) => {
    await store(tx);
    const kept = storedDocumentHeadWithLinks(tx, documentId);
    expect(kept?.links).toHaveLength(2);
    expect(kept).toEqual(
      (await getCurrentDocumentHeadWithLinks(documentId, tx)) ?? undefined,
    );
    // Resolving from them reads one statement less, to the same end.
    const read = await resolve(tx, false);
    const fromKept = await resolve(tx, true);
    expect(fromKept.result).toEqual(read.result);
    expect(fromKept.statements).toBe(read.statements - 1);
    // A caller holds a copy: nothing it does to it reaches what is kept.
    kept?.links.pop();
    expect(storedDocumentHeadWithLinks(tx, documentId)?.links).toHaveLength(2);
    expect(
      storedDocumentHeadWithLinks(tx, crypto.randomUUID()),
    ).toBeUndefined();
  });

  // Nothing is carried out of the transaction that stored it: in another
  // one, and on the root executor, asking for the kept head reads the head.
  expect(storedDocumentHeadWithLinks(db, documentId)).toBeUndefined();
  await db.transaction(async (tx) => {
    expect(storedDocumentHeadWithLinks(tx, documentId)).toBeUndefined();
    const read = await resolve(tx, false);
    const asked = await resolve(tx, true);
    expect(asked.statements).toBe(read.statements);
    expect(asked.result).toEqual(read.result);
  });
  const askedOnRoot = await resolve(db, true);
  expect(askedOnRoot.statements).toBe((await resolve(db, false)).statements);

  // A replay does not advance the head, so this transaction does not hold it
  // and nothing is kept.
  await db.transaction(async (tx) => {
    const head = await store(tx);
    expect(head.manifestHash).toBe(manifest.manifestHash);
    expect(storedDocumentHeadWithLinks(tx, documentId)).toBeUndefined();
  });
});

/** For each insert of content-key targets, whether it returns its rows. */
function targetInsertsReturning(queries: readonly { readonly sql: string }[]) {
  return queries
    .filter(({ sql }) =>
      sql.startsWith('insert into "document_content_key_targets" '),
    )
    .map(({ sql }) => sql.includes(" returning "));
}

test("a create stores its first bundle without re-reading what it wrote", async () => {
  const plainFixture = await newDocumentFixture();
  const { queries: plainQueries, result: plain } = await traceDocumentCreate(
    () =>
      db.transaction((tx) =>
        storeFirstBundle(tx, plainFixture, { asCreate: false }),
      ),
  );
  // The targets of an epoch row the store inserted come from their insert.
  expect(targetInsertsReturning(plainQueries)).toEqual([true]);
  const createFixture = await newDocumentFixture();
  const created = await db.transaction((tx) =>
    storeFirstBundle(tx, createFixture, { asCreate: true }),
  );

  // A create resolves its targets from the head and links it stored, learns
  // from its epoch insert that the document had no epoch, and takes the
  // stored targets from their insert: the target resolution and two inserts
  // are all it sends.
  expect(created.storedLinkSetHead).toBeDefined();
  expect(created.statements).toBe(created.targetStatements + 2);
  // Any other first bundle reads the head with its links and the latest
  // epoch, and takes the targets of the epoch row it inserted the same way.
  expect(plain.statements).toBe(plain.targetStatements + 4);
  for (const { fixture, stored } of [
    { fixture: plainFixture, stored: plain },
    { fixture: createFixture, stored: created },
  ]) {
    const { currentTargets, ...bundle } = stored.result;
    expect(currentTargets).toEqual(stored.targets);
    expect(bundle.targets).toEqual(targetEnvelopes(stored.targets));
    // The returned bundle is the one a read of the stored rows builds.
    expect(
      await getDocumentContentKeyBundle(fixture.documentId, 1, db),
    ).toEqual(bundle);
  }
});

const strayEpoch = (
  documentId: string,
  contentKeyCommitment: string,
  contentKeyEpoch = 1,
) => ({
  bundleHash: "2".repeat(64),
  contentKeyCommitment,
  contentKeyEpoch,
  documentId,
  linkSetManifestHash: "0".repeat(64),
  predecessorBridge: null,
  sealedKeyring: null,
  signedBundle: {
    contentKeyCommitment,
    contentKeyEpoch,
    documentId,
    linkSetManifestHash: "0".repeat(64),
    authorizingManifestHashes: ["3".repeat(64)],
    openingContainerManifestHashes: ["3".repeat(64)],
    organizationId: "00000000-0000-4000-8000-000000000001",
    predecessorBridgeHash: null as string | null,
    sealedKeyringHash: null as string | null,
    signature: "A".repeat(16),
    signedAt: "2026-12-04T00:00:00.000Z",
    signerDeviceId: "test-device",
    signerKeyFingerprint: "4".repeat(64),
    signerUserId: "00000000-0000-4000-8000-000000000101",
    version: 1 as const,
  },
  targetHash: "1".repeat(64),
});

/**
 * Plant an epoch row the way every epoch writer writes one, dropping the
 * transaction's kept latest row first, so these tests never depend on
 * nothing having read the latest epoch before the row appears.
 */
async function plantStrayEpoch(
  tx: DatabaseTransaction,
  row: ReturnType<typeof strayEpoch>,
) {
  forgetLatestDocumentContentKeyEpochs(tx);
  await tx.insert(documentContentKeyEpochs).values(row);
}

function storedEpochs(documentId: string) {
  return db
    .select({ contentKeyEpoch: documentContentKeyEpochs.contentKeyEpoch })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId))
    .orderBy(asc(documentContentKeyEpochs.contentKeyEpoch));
}

// No flow leaves an epoch row for a document that has no row: purge deletes
// a document's epochs before its row, and a bundle write needs the document's
// head. These tests plant one anyway, and require a create's store to treat
// it exactly as the ordinary store does.
for (const asCreate of [false, true]) {
  test(`a stray epoch row at the same epoch is reconciled the same way (create=${asCreate})`, async () => {
    // Same commitment: the row is carried, its metadata refreshed in place.
    const fixture = await newDocumentFixture();
    const { queries, result: stored } = await traceDocumentCreate(() =>
      db.transaction((tx) =>
        storeFirstBundle(tx, fixture, {
          asCreate,
          beforeBundle: async (_targets, matching) => {
            if (!matching.signedBundle) {
              throw new Error("Expected signed bundle");
            }
            await plantStrayEpoch(tx, {
              ...strayEpoch(fixture.documentId, matching.contentKeyCommitment),
              bundleHash: await computeDocumentContentKeyBundleHash(
                matching.signedBundle,
              ),
              signedBundle: {
                ...matching.signedBundle,
                authorizingManifestHashes: [
                  ...matching.signedBundle.authorizingManifestHashes,
                ],
                openingContainerManifestHashes: [
                  ...matching.signedBundle.openingContainerManifestHashes,
                ],
              },
            });
          },
        }),
      ),
    );
    // Targets added to an epoch row that was already there are read back
    // with the rest, so their insert returns nothing.
    expect(targetInsertsReturning(queries)).toEqual([false]);
    const { currentTargets: _targets, ...bundle } = stored.result;
    expect(bundle.linkSetManifestHash).toBe(stored.targets.linkSetManifestHash);
    expect(bundle.targetHash).toBe(stored.targets.documentKeyTargetHash);
    expect(bundle.targets).toEqual(targetEnvelopes(stored.targets));
    expect(
      await db
        .select({
          linkSetManifestHash: documentContentKeyEpochs.linkSetManifestHash,
          targetHash: documentContentKeyEpochs.targetHash,
        })
        .from(documentContentKeyEpochs)
        .where(eq(documentContentKeyEpochs.documentId, fixture.documentId)),
    ).toEqual([
      {
        linkSetManifestHash: stored.targets.linkSetManifestHash,
        targetHash: stored.targets.documentKeyTargetHash,
      },
    ]);
    expect(
      await getDocumentContentKeyBundle(fixture.documentId, 1, db),
    ).toEqual(bundle);

    // Another key's commitment at that epoch is refused, and nothing commits.
    const refused = await newDocumentFixture();
    await expect(
      db.transaction((tx) =>
        storeFirstBundle(tx, refused, {
          asCreate,
          beforeBundle: async (_targets, matching) => {
            if (!matching.signedBundle) {
              throw new Error("Expected signed bundle");
            }
            await plantStrayEpoch(tx, {
              ...strayEpoch(refused.documentId, "d".repeat(64)),
              bundleHash: await computeDocumentContentKeyBundleHash(
                matching.signedBundle,
              ),
              signedBundle: {
                ...matching.signedBundle,
                authorizingManifestHashes: [
                  ...matching.signedBundle.authorizingManifestHashes,
                ],
                openingContainerManifestHashes: [
                  ...matching.signedBundle.openingContainerManifestHashes,
                ],
              },
            });
          },
        }),
      ),
    ).rejects.toThrow(
      "Document content-key commitment does not match its epoch",
    );
    expect(
      await getDocumentContentKeyBundle(refused.documentId, 1, db),
    ).toBeNull();
  });

  test(`a stray epoch row at another epoch is planned against the same way (create=${asCreate})`, async () => {
    // A higher epoch makes the submitted one stale, and nothing commits.
    const stale = await newDocumentFixture();
    const staleCommitment = await fixtureDocumentContentKeyCommitment(
      stale.documentId,
      2,
    );
    await expect(
      db.transaction((tx) =>
        storeFirstBundle(tx, stale, {
          asCreate,
          beforeBundle: async () => {
            await plantStrayEpoch(
              tx,
              strayEpoch(stale.documentId, staleCommitment, 2),
            );
          },
        }),
      ),
    ).rejects.toThrow("Document content key epoch is stale");
    expect(await storedEpochs(stale.documentId)).toEqual([]);

    // A lower epoch makes the submitted one a rotation past it.
    const rotated = await newDocumentFixture();
    const rotatedCommitment1 = await fixtureDocumentContentKeyCommitment(
      rotated.documentId,
      1,
    );
    const stored = await db.transaction((tx) =>
      storeFirstBundle(tx, rotated, {
        asCreate,
        contentKeyEpoch: 2,
        beforeBundle: async () => {
          await plantStrayEpoch(
            tx,
            strayEpoch(rotated.documentId, rotatedCommitment1),
          );
        },
      }),
    );
    const { currentTargets: _targets, ...bundle } = stored.result;
    expect(bundle.contentKeyEpoch).toBe(2);
    expect(await storedEpochs(rotated.documentId)).toEqual([
      { contentKeyEpoch: 1 },
      { contentKeyEpoch: 2 },
    ]);
    expect(
      await getDocumentContentKeyBundle(rotated.documentId, 2, db),
    ).toEqual(bundle);
  });
}

test("the latest epoch row is kept under the exclusive head until an epoch write", async () => {
  const fixture = await newDocumentFixture();
  const { documentId } = fixture;
  const { targets } = await db.transaction((tx) =>
    storeFirstBundle(tx, fixture, { asCreate: true }),
  );
  const readTwice = (executor: typeof db | DatabaseTransaction) =>
    counted(async () => [
      await getLatestDocumentContentKeyEpoch(documentId, executor),
      await getLatestDocumentContentKeyEpoch(documentId, executor),
    ]);

  // Without the exclusive head lock every read selects: another transaction
  // holding the head shared could write an epoch between them.
  expect((await readTwice(db)).statements).toBe(2);
  await db.transaction(async (tx) => {
    expect((await readTwice(tx)).statements).toBe(2);
    await lockAccessManifestHeadsForShare("document", [documentId], tx);
    expect((await readTwice(tx)).statements).toBe(2);
  });

  await db.transaction(async (tx) => {
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const kept = await readTwice(tx);
    expect(kept).toEqual({ result: [1, 1], statements: 1 });

    // An epoch this transaction writes is what its next read returns.
    const epoch2Input = await signedDocumentContentKeyBundleInput({
      contentKeyEpoch: 2,
      documentId,
      resolvedTargets: targets,
      targets: targetEnvelopes(targets, "rotated"),
    });
    await storeDocumentContentKeyBundleInTransaction(epoch2Input, tx);
    expect(await readTwice(tx)).toEqual({ result: [2, 2], statements: 1 });
  });
  expect(await getLatestDocumentContentKeyEpoch(documentId, db)).toBe(2);
});
