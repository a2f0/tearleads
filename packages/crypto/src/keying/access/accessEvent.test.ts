import { expect, test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { fixtureHash } from "../core/canonical.testFixtures";
import type { KeyingVerificationCode } from "../core/verificationError";
import {
  expectVerificationError,
  expectVerified,
} from "../core/verificationError.testFixtures";
import type { AccessEvent, AccessManifestCheckpoint } from "../index";
import {
  computeAccessManifestHash,
  computeKeyingDomainHash,
  verifyAccessManifest,
  verifySignedAccessEvent,
} from "../index";
import {
  createManifest,
  createSignedContainerEvent,
  createVerifiedAccessManifestCheckpointFixture,
  createVerifiedEvent,
} from "./accessEvent.testFixtures";

/** Verifies a signed fixture, with what a test changes of it. */
const verifySigned = (
  {
    body,
    event,
    signingPublicKey,
  }: Awaited<ReturnType<typeof createSignedContainerEvent>>,
  changes: Partial<Parameters<typeof verifySignedAccessEvent>[0]> = {},
) =>
  verifySignedAccessEvent({
    body,
    event,
    signerPublicKey: signingPublicKey,
    ...changes,
  });

/** Holds an event changed after it was signed to the refusal `code`. */
async function expectTamperedRefused(
  fields: Partial<AccessEvent>,
  code: KeyingVerificationCode,
) {
  const fixture = await createSignedContainerEvent({});
  const event = { ...fixture.event, ...fields };
  expectVerificationError(await verifySigned(fixture, { event }), code);
}

/** Holds an event signed with `overrides` to the refusal `code`. */
async function expectOverridesRefused(
  overrides: Partial<AccessEvent>,
  code: KeyingVerificationCode,
) {
  const fixture = await createSignedContainerEvent({ overrides });
  expectVerificationError(await verifySigned(fixture), code);
}

/** The first two manifests of one object, each with its checkpoint. */
async function createCheckpointedPair() {
  const first = await createVerifiedAccessManifestCheckpointFixture({
    epoch: 1,
    previousManifestHash: null,
  });
  const second = await createVerifiedAccessManifestCheckpointFixture({
    epoch: 2,
    previousManifestHash: first.manifestHash,
  });
  return { first, second };
}

async function createManifestFixture() {
  const event = await createVerifiedEvent();
  return { event, ...(await createManifest(event)) };
}

/** Verifies a manifest against its own hash, with what a test changes. */
const verifyManifest = (
  {
    event,
    manifest,
    manifestHash,
  }: Pick<
    Awaited<ReturnType<typeof createManifestFixture>>,
    "event" | "manifest" | "manifestHash"
  >,
  changes: Partial<Parameters<typeof verifyAccessManifest>[0]> = {},
) =>
  verifyAccessManifest({
    manifest,
    expectedManifestHash: manifestHash,
    event,
    ...changes,
  });

test("verifySignedAccessEvent accepts a valid signed event and normalizes dependency order", async () => {
  const fixture = await createSignedContainerEvent({});
  const dependencyManifestHashes = fixture.event.dependencyManifestHashes;
  const result = await verifySigned(fixture);

  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.event.dependencyManifestHashes).toEqual(
      [...dependencyManifestHashes].sort(),
    );
    expect(result.value.eventHash).toHaveLength(64);
  }
});

test("verifySignedAccessEvent rejects unexpected and missing fields", async () => {
  const fixture = await createSignedContainerEvent({});
  const extraFieldResult = await verifySigned(fixture, {
    event: { ...fixture.event, extra: "not allowed" } as AccessEvent,
  });
  expectVerificationError(extraFieldResult, "invalid_shape");

  const missingObjectId = { ...fixture.event } as Partial<AccessEvent>;
  delete missingObjectId.objectId;
  const missingFieldResult = await verifySigned(fixture, {
    event: missingObjectId as AccessEvent,
  });
  expectVerificationError(missingFieldResult, "invalid_shape");
});

test("verifySignedAccessEvent rejects added prototype-named body fields", async () => {
  const fixture = await createSignedContainerEvent({});
  const result = await verifySigned(fixture, {
    body: { ...fixture.body, ["__proto__"]: "unsigned field" },
  });

  expectVerificationError(result, "hash_mismatch");
});

test("verifySignedAccessEvent rejects tampered bodies and wrong domain hashes", async () => {
  const fixture = await createSignedContainerEvent({});
  const tamperedBodyResult = await verifySigned(fixture, {
    body: { action: "revoke" },
  });
  expectVerificationError(tamperedBodyResult, "hash_mismatch");

  const wrongDomainBodyHash = await computeKeyingDomainHash(
    "tearleads.keying.document-content-key-targets",
    [{ action: "grant" }],
  );
  await expectOverridesRefused(
    { bodyHash: wrongDomainBodyHash },
    "hash_mismatch",
  );
});

test("verifySignedAccessEvent rejects bad signatures and wrong signer fingerprints", async () => {
  await expectTamperedRefused(
    { eventId: "tampered-event-id" },
    "signature_mismatch",
  );

  const otherSigning = generateSigningSeedAndKeyPair();
  await expectOverridesRefused(
    {
      signerKeyFingerprint: await toFingerprint(otherSigning.signingPublicKey),
    },
    "signer_mismatch",
  );
});

test("verifySignedAccessEvent rejects event/object kind domain mismatches", async () => {
  await expectTamperedRefused({ objectKind: "document" }, "object_mismatch");
});

test("verifyAccessManifest accepts a valid manifest", async () => {
  const fixture = await createManifestFixture();
  const result = await verifyManifest(fixture, {
    expectedObject: { objectKind: "container", objectId: "container-1" },
    expectedPreviousManifestHash: fixture.event.event.previousManifestHash,
  });

  expect(expectVerified(result).manifestHash).toBe(fixture.manifestHash);
});

test("verifyAccessManifest rejects tampered manifest hashes and stale predecessors", async () => {
  const fixture = await createManifestFixture();
  const wrongHashResult = await verifyManifest(fixture, {
    expectedManifestHash: await fixtureHash("wrong-manifest-hash"),
  });
  expectVerificationError(wrongHashResult, "hash_mismatch");

  const stalePredecessorResult = await verifyManifest(fixture, {
    expectedManifestHash: await computeAccessManifestHash(fixture.manifest),
    expectedPreviousManifestHash: await fixtureHash("unexpected-previous"),
  });
  expectVerificationError(stalePredecessorResult, "stale_predecessor");
});

test("verifyAccessManifest rejects wrong expected object ids", async () => {
  const result = await verifyManifest(await createManifestFixture(), {
    expectedObject: { objectKind: "container", objectId: "other-container" },
  });

  expectVerificationError(result, "object_mismatch");
});

test("verifyAccessManifest rejects duplicate referenced principal heads", async () => {
  const { manifest } = await createManifestFixture();
  const referencedPrincipalHead = manifest.referencedPrincipalHeads.at(0);

  if (!referencedPrincipalHead) {
    throw new Error("expected manifest fixture to include a principal head");
  }

  await expect(
    computeAccessManifestHash({
      ...manifest,
      referencedPrincipalHeads: [
        referencedPrincipalHead,
        referencedPrincipalHead,
      ],
    }),
  ).rejects.toThrow(
    "access manifest referencedPrincipalHeads contains a duplicate",
  );
});

test("verifyAccessManifest rejects rollback and equivocation against local checkpoints", async () => {
  const { first, second } = await createCheckpointedPair();
  const checkpoint: AccessManifestCheckpoint = second.checkpoint;

  const rollback = await verifyManifest(first, {
    localCheckpoint: checkpoint,
  });
  expectVerificationError(rollback, "rollback");

  const alternateSecond = await createVerifiedAccessManifestCheckpointFixture({
    epoch: 2,
    previousManifestHash: first.manifestHash,
    structuralLabel: "alternate-second-structural",
  });
  const equivocation = await verifyManifest(alternateSecond, {
    localCheckpoint: checkpoint,
  });
  expectVerificationError(equivocation, "equivocation");
});

test("verifyAccessManifest requires a verified predecessor chain to advance past a checkpoint gap", async () => {
  const { first, second } = await createCheckpointedPair();
  const third = await createVerifiedAccessManifestCheckpointFixture({
    epoch: 3,
    previousManifestHash: second.manifestHash,
  });

  const missingProof = await verifyManifest(third, {
    localCheckpoint: first.checkpoint,
  });
  expectVerificationError(missingProof, "stale_predecessor");

  const withProof = await verifyManifest(third, {
    localCheckpoint: first.checkpoint,
    checkpointPredecessors: [second],
  });
  expect(expectVerified(withProof).checkpoint).toEqual(third.checkpoint);
});
