import { expect, test } from "bun:test";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
  IdentityStateHead,
  VerifiedAccessManifestCheckpointEvidence,
} from "../index";
import { verifyIdentityStateCheckpoint } from "../index";

type RawAccessManifestCheckpointEvidence = {
  readonly checkpoint: AccessManifestCheckpoint;
  readonly manifest: AccessManifest;
  readonly manifestHash: string;
};
const rawCheckpointEvidenceIsVerified: RawAccessManifestCheckpointEvidence extends VerifiedAccessManifestCheckpointEvidence
  ? true
  : false = false;

async function identityHead(
  version: number,
  label: string,
  previous?: IdentityStateHead,
): Promise<IdentityStateHead> {
  return {
    identityId: "user-1",
    version,
    stateHash: await fixtureHash(label),
    previousStateHash: previous?.stateHash ?? null,
  };
}

test("access manifest checkpoint evidence requires a verification brand", () => {
  expect(rawCheckpointEvidenceIsVerified).toBe(false);
});

test("verifyIdentityStateCheckpoint rejects rollback and equivocation against local checkpoints", async () => {
  const first = await identityHead(1, "identity-state-1");
  const second = await identityHead(2, "identity-state-2", first);
  const verifiedSecond = await verifyIdentityStateCheckpoint({ head: second });

  if (!verifiedSecond.ok) {
    throw verifiedSecond.error;
  }

  const rollback = await verifyIdentityStateCheckpoint({
    head: first,
    localCheckpoint: verifiedSecond.value.checkpoint,
  });
  expectVerificationError(rollback, "rollback");

  const equivocation = await verifyIdentityStateCheckpoint({
    head: {
      ...first,
      stateHash: await fixtureHash("identity-state-1-alt"),
    },
    localCheckpoint: {
      identityId: first.identityId,
      version: first.version,
      stateHash: first.stateHash,
    },
  });
  expectVerificationError(equivocation, "equivocation");
});

test("verifyIdentityStateCheckpoint requires a predecessor chain to advance past a checkpoint gap", async () => {
  const first = await identityHead(1, "identity-state-gap-1");
  const second = await identityHead(2, "identity-state-gap-2", first);
  const third = await identityHead(3, "identity-state-gap-3", second);
  const checkpoint = {
    identityId: first.identityId,
    version: first.version,
    stateHash: first.stateHash,
  };

  const missingProof = await verifyIdentityStateCheckpoint({
    head: third,
    localCheckpoint: checkpoint,
  });
  expectVerificationError(missingProof, "stale_predecessor");

  const withProof = await verifyIdentityStateCheckpoint({
    head: third,
    localCheckpoint: checkpoint,
    checkpointPredecessors: [second],
  });
  expect(withProof.ok).toBe(true);
  if (withProof.ok) {
    expect(withProof.value.checkpoint.stateHash).toBe(third.stateHash);
  }
});
