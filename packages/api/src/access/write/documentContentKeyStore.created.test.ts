import { expect, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { documentContentKeyEpochs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createVerifiedContainerManifest,
  createVerifiedDocumentLinkSetManifest,
  insertContainerKeyEpoch,
  targetEnvelopes,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { CONTENT_KEY_COMMITMENT_FIXTURE } from "../../../test/helpers/documentEnvelopeFixture";
import {
  lockAccessManifestHeadsForShare,
  lockAccessManifestHeadsForUpdate,
} from "../read/accessManifestStore";
import {
  getDocumentContentKeyBundle,
  latestDocumentContentKeyEpochUnderHeadLock,
} from "../read/documentContentKeyStore";
import { resolveCurrentDocumentKekTargets } from "../read/documentKekTargets";
import { getCurrentDocumentHeadWithLinks } from "../shared/internal/accessManifestHeadReads";
import {
  storedDocumentHeadWithLinks,
  storeVerifiedAccessManifest,
  storeVerifiedAccessManifestInTransaction,
} from "./accessManifestStore";
import { storeDocumentContentKeyBundleInTransaction } from "./documentContentKeyStore";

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
    readonly beforeBundle?: (
      targets: Awaited<ReturnType<typeof resolveCurrentDocumentKekTargets>>,
    ) => Promise<void>;
  },
) {
  const { documentId, manifest } = fixture;
  const head = await storeVerifiedAccessManifestInTransaction(
    { verifiedManifest: manifest },
    tx,
  );
  const storedLinkSetHead = storedDocumentHeadWithLinks(tx, manifest, head);
  const targets = await resolveCurrentDocumentKekTargets(documentId, tx);
  // What resolving the KEK targets alone costs from the head and links held.
  const { statements: targetStatements } = await counted(() =>
    resolveCurrentDocumentKekTargets(documentId, tx, false, storedLinkSetHead),
  );
  await input.beforeBundle?.(targets);
  const stored = await counted(() =>
    storeDocumentContentKeyBundleInTransaction(
      {
        documentId,
        contentKeyCommitment:
          input.contentKeyCommitment ?? CONTENT_KEY_COMMITMENT_FIXTURE,
        contentKeyEpoch: 1,
        linkSetManifestHash: targets.linkSetManifestHash,
        targetHash: targets.documentKeyTargetHash,
        targets: targetEnvelopes(targets),
        ...(input.asCreate
          ? { documentInsertedInTransaction: true, storedLinkSetHead }
          : {}),
      },
      tx,
    ),
  );
  return { ...stored, storedLinkSetHead, targetStatements, targets };
}

test("the head and links a transaction stored are the ones it would read", async () => {
  const fixture = await newDocumentFixture();
  const { documentId, manifest } = fixture;
  await db.transaction(async (tx) => {
    const head = await storeVerifiedAccessManifestInTransaction(
      { verifiedManifest: manifest },
      tx,
    );
    const stored = storedDocumentHeadWithLinks(tx, manifest, head);
    expect(stored?.links).toHaveLength(2);
    expect(stored).toEqual(
      (await getCurrentDocumentHeadWithLinks(documentId, tx)) ?? undefined,
    );
    // Resolving from the stored head reads one statement less, to the same end.
    const read = await counted(() =>
      resolveCurrentDocumentKekTargets(documentId, tx),
    );
    const carried = await counted(() =>
      resolveCurrentDocumentKekTargets(documentId, tx, false, stored),
    );
    expect(carried.result).toEqual(read.result);
    expect(carried.statements).toBe(read.statements - 1);
    // Another document's stored head is not used.
    const other = await counted(() =>
      resolveCurrentDocumentKekTargets(
        documentId,
        tx,
        false,
        stored && {
          ...stored,
          head: { ...stored.head, objectId: crypto.randomUUID() },
        },
      ),
    );
    expect(other.statements).toBe(read.statements);
  });

  // A replay does not advance the head, so this transaction does not hold it.
  await db.transaction(async (tx) => {
    const head = await storeVerifiedAccessManifestInTransaction(
      { verifiedManifest: manifest },
      tx,
    );
    expect(head.manifestHash).toBe(manifest.manifestHash);
    expect(storedDocumentHeadWithLinks(tx, manifest, head)).toBeUndefined();
  });
});

test("a create stores its first bundle without re-reading what it wrote", async () => {
  const plainFixture = await newDocumentFixture();
  const plain = await db.transaction((tx) =>
    storeFirstBundle(tx, plainFixture, { asCreate: false }),
  );
  const createFixture = await newDocumentFixture();
  const created = await db.transaction((tx) =>
    storeFirstBundle(tx, createFixture, { asCreate: true }),
  );

  // A create resolves its targets from the head and links it stored, reads no
  // latest epoch of a document with none, and takes the stored targets from
  // their insert: the target resolution and two inserts are all it sends.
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

for (const asCreate of [false, true]) {
  test(`a stray epoch row is reconciled the same way (create=${asCreate})`, async () => {
    const strayEpoch = (documentId: string, contentKeyCommitment: string) => ({
      contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: "0".repeat(64),
      targetHash: "1".repeat(64),
    });

    // Same commitment: the row is carried, its metadata refreshed in place.
    const fixture = await newDocumentFixture();
    const stored = await db.transaction((tx) =>
      storeFirstBundle(tx, fixture, {
        asCreate,
        beforeBundle: async () => {
          await tx
            .insert(documentContentKeyEpochs)
            .values(
              strayEpoch(fixture.documentId, CONTENT_KEY_COMMITMENT_FIXTURE),
            );
        },
      }),
    );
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
          beforeBundle: async () => {
            await tx
              .insert(documentContentKeyEpochs)
              .values(strayEpoch(refused.documentId, "d".repeat(64)));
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
}

test("the latest epoch read is kept only under the exclusive document head", async () => {
  const fixture = await newDocumentFixture();
  const { documentId } = fixture;
  await db.transaction((tx) =>
    storeFirstBundle(tx, fixture, { asCreate: true }),
  );

  expect(
    latestDocumentContentKeyEpochUnderHeadLock(documentId, db),
  ).toBeUndefined();
  await db.transaction(async (tx) => {
    expect(
      latestDocumentContentKeyEpochUnderHeadLock(documentId, tx),
    ).toBeUndefined();
    // A shared head lock admits other bundle writers, so nothing is kept.
    await lockAccessManifestHeadsForShare("document", [documentId], tx);
    expect(
      latestDocumentContentKeyEpochUnderHeadLock(documentId, tx),
    ).toBeUndefined();
  });
  await db.transaction(async (tx) => {
    await lockAccessManifestHeadsForUpdate("document", [documentId], tx);
    const latest = latestDocumentContentKeyEpochUnderHeadLock(documentId, tx);
    if (!latest) throw new Error("Expected a shared latest epoch read");
    // Created lazily: the lock alone sends nothing.
    const reads = await counted(async () => [
      await latest.row(),
      await latest.row(),
    ]);
    expect(reads.statements).toBe(1);
    expect(reads.result.map((row) => row?.contentKeyEpoch)).toEqual([1, 1]);
  });
});
