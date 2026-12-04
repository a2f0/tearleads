import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifestPrincipalHeadProjection,
} from "@tearleads/api-shared/schema";
import {
  type AccessManifest,
  computeAccessEventBodyHash,
  computeAccessManifestHash,
  generateSigningSeedAndKeyPair,
  signAccessEvent,
  toFingerprint,
  type VerifiedAccessManifest,
  verifyAccessManifest,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import {
  getAccessManifestBundle,
  getCurrentAccessManifestHead,
  listAccessManifestPrincipalHeadProjection,
} from "../read/accessManifestStore";
import {
  regenerateAccessManifestProjections,
  storeVerifiedAccessEventInTransaction,
  storeVerifiedAccessManifest,
  storeVerifiedAccessManifestInTransaction,
} from "./accessManifestStore";

function hashOfChar(char: string): string {
  return char.repeat(64);
}

async function createVerifiedAccessManifest(input: {
  dependencyManifestHashes?: string[];
  epoch?: number;
  objectId?: string;
  organizationId?: string;
  previousManifestHash?: string | null;
  referencedPrincipalHeads?: AccessManifest["referencedPrincipalHeads"];
  salt?: string;
}): Promise<VerifiedAccessManifest> {
  const objectId = input.objectId ?? crypto.randomUUID();
  const organizationId = input.organizationId ?? crypto.randomUUID();
  const epoch = input.epoch ?? 1;
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const signerKeyFingerprint = await toFingerprint(signingPublicKey);
  const body = {
    accessLevel: "admin",
    recipientId: crypto.randomUUID(),
    salt: input.salt ?? crypto.randomUUID(),
  };
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: "container.grant",
      objectKind: "container",
      objectId,
      organizationId,
      previousManifestHash: input.previousManifestHash ?? null,
      dependencyManifestHashes: input.dependencyManifestHashes ?? [],
      bodyHash: await computeAccessEventBodyHash(body),
      signerUserId: crypto.randomUUID(),
      signerDeviceId: "device-1",
      signerKeyFingerprint,
      signedAt: new Date(`2026-04-0${epoch}T00:00:00.000Z`).toISOString(),
    },
    signingPrivateKey,
  );
  const verifiedEvent = await verifySignedAccessEvent({
    body,
    event,
    signerPublicKey: signingPublicKey,
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  const manifest: AccessManifest = {
    version: 1,
    objectKind: "container",
    objectId,
    organizationId,
    epoch,
    previousManifestHash: input.previousManifestHash ?? null,
    eventHash: verifiedEvent.value.eventHash,
    structuralHash: hashOfChar("a"),
    grantRoot: hashOfChar("b"),
    referencedPrincipalHeads: input.referencedPrincipalHeads ?? [],
    referencedUserDeviceHeads: [],
    keyTargetHash: hashOfChar("c"),
  };
  const expectedManifestHash = await computeAccessManifestHash(manifest);
  const verifiedManifest = await verifyAccessManifest({
    event: verifiedEvent.value,
    expectedManifestHash,
    expectedObject: { objectKind: "container", objectId },
    expectedPreviousManifestHash: input.previousManifestHash ?? null,
    manifest,
  });

  if (!verifiedManifest.ok) {
    throw verifiedManifest.error;
  }

  return verifiedManifest.value;
}

test("storeVerifiedAccessManifest persists event, manifest, head, and derived projections", async () => {
  const referencedPrincipalHead = {
    principalType: "group" as const,
    principalId: crypto.randomUUID(),
    version: 1,
    keyEpoch: 1,
    stateHash: hashOfChar("d"),
    keyFingerprint: hashOfChar("e"),
  };
  const verifiedManifest = await createVerifiedAccessManifest({
    dependencyManifestHashes: [hashOfChar("0"), hashOfChar("1")],
    referencedPrincipalHeads: [referencedPrincipalHead],
  });

  const head = await storeVerifiedAccessManifest({ verifiedManifest }, db);

  expect(head).toMatchObject({
    objectKind: "container",
    objectId: verifiedManifest.manifest.objectId,
    organizationId: verifiedManifest.manifest.organizationId,
    epoch: 1,
    manifestHash: verifiedManifest.manifestHash,
  });
  await expect(
    getCurrentAccessManifestHead(
      "container",
      verifiedManifest.manifest.objectId,
      db,
    ),
  ).resolves.toMatchObject({
    epoch: 1,
    manifestHash: verifiedManifest.manifestHash,
  });
  expect(
    await db
      .select({
        dependencyManifestHashes: accessEvents.dependencyManifestHashes,
      })
      .from(accessEvents)
      .where(eq(accessEvents.eventHash, verifiedManifest.event.eventHash)),
  ).toEqual([{ dependencyManifestHashes: [hashOfChar("0"), hashOfChar("1")] }]);
  await expect(
    listAccessManifestPrincipalHeadProjection(
      verifiedManifest.manifestHash,
      db,
    ),
  ).resolves.toEqual([
    {
      manifestHash: verifiedManifest.manifestHash,
      objectKind: "container",
      objectId: verifiedManifest.manifest.objectId,
      ...referencedPrincipalHead,
    },
  ]);
});

test("access manifest projections can be regenerated from stored manifest rows", async () => {
  const verifiedManifest = await createVerifiedAccessManifest({
    dependencyManifestHashes: [hashOfChar("2")],
    referencedPrincipalHeads: [
      {
        principalType: "organization",
        principalId: crypto.randomUUID(),
        version: 1,
        keyEpoch: 3,
        stateHash: hashOfChar("3"),
        keyFingerprint: hashOfChar("4"),
      },
    ],
  });
  await storeVerifiedAccessManifest({ verifiedManifest }, db);

  await db
    .delete(accessManifestPrincipalHeadProjection)
    .where(
      eq(
        accessManifestPrincipalHeadProjection.manifestHash,
        verifiedManifest.manifestHash,
      ),
    );

  await expect(
    listAccessManifestPrincipalHeadProjection(
      verifiedManifest.manifestHash,
      db,
    ),
  ).resolves.toEqual([]);

  await regenerateAccessManifestProjections(verifiedManifest.manifestHash, db);

  await expect(
    listAccessManifestPrincipalHeadProjection(
      verifiedManifest.manifestHash,
      db,
    ),
  ).resolves.toHaveLength(1);
});

test("access manifest uniqueness rejects two hashes for the same object epoch", async () => {
  const objectId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const firstManifest = await createVerifiedAccessManifest({
    objectId,
    organizationId,
    salt: "first",
  });
  const conflictingManifest = await createVerifiedAccessManifest({
    objectId,
    organizationId,
    salt: "second",
  });

  await storeVerifiedAccessManifest({ verifiedManifest: firstManifest }, db);

  await expect(
    storeVerifiedAccessManifest({ verifiedManifest: conflictingManifest }, db),
  ).rejects.toThrow();
  await expect(
    getCurrentAccessManifestHead("container", objectId, db),
  ).resolves.toMatchObject({
    epoch: 1,
    manifestHash: firstManifest.manifestHash,
  });
});

test("access manifest current head advances monotonically", async () => {
  const objectId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const firstManifest = await createVerifiedAccessManifest({
    objectId,
    organizationId,
  });
  const secondManifest = await createVerifiedAccessManifest({
    dependencyManifestHashes: [firstManifest.manifestHash],
    epoch: 2,
    objectId,
    organizationId,
    previousManifestHash: firstManifest.manifestHash,
  });

  await storeVerifiedAccessManifest({ verifiedManifest: firstManifest }, db);
  await storeVerifiedAccessManifest({ verifiedManifest: secondManifest }, db);
  await storeVerifiedAccessManifest({ verifiedManifest: firstManifest }, db);

  await expect(
    getCurrentAccessManifestHead("container", objectId, db),
  ).resolves.toMatchObject({
    epoch: 2,
    manifestHash: secondManifest.manifestHash,
  });
});

test("a transaction reads back the manifest bundle it inserted without a statement", async () => {
  const verifiedManifest = await createVerifiedAccessManifest({
    dependencyManifestHashes: [hashOfChar("5")],
  });
  const { manifestHash } = verifiedManifest;
  const readInTransaction = (replay: boolean) =>
    db.transaction(async (tx) => {
      await storeVerifiedAccessManifestInTransaction({ verifiedManifest }, tx);
      const counter = { statements: 0 };
      const bundle = await withDatabaseStatementCounter(counter, () =>
        getAccessManifestBundle(manifestHash, tx),
      );
      // A replay inserts neither row, so its bundle is read from storage.
      expect(counter.statements).toBe(replay ? 1 : 0);
      return bundle;
    });

  const inserted = await readInTransaction(false);
  const stored = await getAccessManifestBundle(manifestHash, db);
  expect(stored?.verificationMac).toBeNull();
  expect(stored?.event.eventHash).toBe(verifiedManifest.event.eventHash);
  // The memoized bundle is the one a read of the stored rows converts.
  expect(inserted).toEqual(stored);
  expect(await readInTransaction(true)).toEqual(stored);
});

test("a manifest stored over an event another transaction stored is read back", async () => {
  const verifiedManifest = await createVerifiedAccessManifest({
    dependencyManifestHashes: [hashOfChar("6")],
  });
  const { manifestHash } = verifiedManifest;
  // The event is committed first, as an attachment binding's event is.
  await db.transaction((tx) =>
    storeVerifiedAccessEventInTransaction(verifiedManifest.event, tx),
  );

  const read = await db.transaction(async (tx) => {
    await storeVerifiedAccessManifestInTransaction({ verifiedManifest }, tx);
    const counter = { statements: 0 };
    const bundle = await withDatabaseStatementCounter(counter, () =>
      getAccessManifestBundle(manifestHash, tx),
    );
    // The manifest row is this transaction's, the event row is not: a purge
    // could delete it, so the bundle is not kept and the read selects.
    expect(counter.statements).toBe(1);
    return bundle;
  });
  expect(read?.event.eventHash).toBe(verifiedManifest.event.eventHash);
  expect(read).toEqual(await getAccessManifestBundle(manifestHash, db));
});
