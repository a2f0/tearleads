import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogEntries } from "@tearleads/api-shared/schema";
import { verifyTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { asc, eq } from "drizzle-orm";
import { withActiveTransparencyLogId } from "../../../src/workflows/transparency/activeLog";
import {
  sequenceAndSignTransparencyLog,
  signTransparencyLogFrontier,
} from "../../../src/workflows/transparency/checkpointSigner";
import { TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY } from "../../../src/workflows/transparency/configValidation";
import {
  runGetTransparencyCheckpointWorkflow,
  runGetTransparencyInclusionProofWorkflow,
} from "../../../src/workflows/transparency/readLog";
import {
  createTestWitnessTarget,
  type ProvisionedTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../../src/workflows/transparency/sequencerWitness.testFixtures";
import { verifyRfc6962InclusionProof } from "../../../src/workflows/transparency/tileEngine.testFixtures";

/**
 * Bootstraps an initial witnessed checkpoint for `provisioned`, configures its
 * signing seed in `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` for the duration of
 * `fn`, and scopes `provisioned.logId` as the active transparency log so routes
 * serving inline `transparencyProof` envelopes can drain and prove writes.
 */
export async function withWitnessedActiveTransparencyLog<T>(
  provisioned: ProvisionedTestTransparencyLog,
  fn: () => Promise<T>,
): Promise<T> {
  const t0 = new Date("2026-12-29T12:00:00.000Z");
  await signTransparencyLogFrontier(db, {
    logId: provisioned.logId,
    now: t0,
    signingKey: provisioned.signingKey,
  });
  const witness = createTestWitnessTarget("w-hooks.example/v1", 0x67);
  await witnessCurrentFrontierForTest(provisioned, witness, t0);

  const previous = process.env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY];
  process.env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY] = JSON.stringify([
    {
      ...(provisioned.c2spKeyPair === null
        ? {}
        : {
            c2spEd25519SeedBase64: Buffer.from(
              provisioned.c2spKeyPair.seed,
            ).toString("base64"),
          }),
      logId: provisioned.logId,
      mlDsa87SeedBase64: Buffer.from(provisioned.mlDsa87Seed).toString(
        "base64",
      ),
    },
  ]);
  try {
    return await withActiveTransparencyLogId(provisioned.logId, fn);
  } finally {
    if (previous === undefined) {
      delete process.env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY];
    } else {
      process.env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY] = previous;
    }
  }
}

export interface SequencedTransparencyEntryRow {
  readonly canonicalLeafJson: string;
  readonly leafHash: string;
  readonly leafIndex: number;
  readonly leafKind: string;
  readonly objectKey: string;
}

/**
 * Sequences all pending leaves for `provisioned`, asserts zero quarantines,
 * loads every sequenced entry, verifies the ML-DSA-87 + C2SP checkpoint, and
 * verifies one RFC 6962 inclusion proof per emitted leaf kind.
 */
export async function sequenceVerifyAllKindsAndLoadEntries(
  provisioned: ProvisionedTestTransparencyLog,
  options: { readonly minLeafKinds?: number | undefined } = {},
): Promise<readonly SequencedTransparencyEntryRow[]> {
  const seqOutcome = await sequenceAndSignTransparencyLog(db, {
    logId: provisioned.logId,
    signingKey: provisioned.signingKey,
  });
  expect(seqOutcome.quarantinedEvents).toEqual([]);
  expect(["signed", "up_to_date"]).toContain(seqOutcome.signResult.status);

  const entries = await db
    .select({
      canonicalLeafJson: transparencyLogEntries.canonicalLeafJson,
      leafHash: transparencyLogEntries.leafHash,
      leafIndex: transparencyLogEntries.leafIndex,
      leafKind: transparencyLogEntries.leafKind,
      objectKey: transparencyLogEntries.objectKey,
    })
    .from(transparencyLogEntries)
    .where(eq(transparencyLogEntries.logId, provisioned.logId))
    .orderBy(asc(transparencyLogEntries.leafIndex));

  const cp = await runGetTransparencyCheckpointWorkflow(db, provisioned.logId);
  if (!cp.signedCheckpoint || !provisioned.c2spKeyPair) {
    throw new Error("expected signed checkpoint");
  }
  const verifiedCp = await verifyTransparencyCheckpoint({
    c2spEd25519PublicKey: provisioned.c2spKeyPair.publicKey,
    checkpointJson: JSON.stringify(cp.signedCheckpoint),
    logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
  });
  expect(verifiedCp.ok).toBe(true);

  const sampleByKind = new Map<string, SequencedTransparencyEntryRow>();
  for (const entry of entries) {
    sampleByKind.set(entry.leafKind, entry);
  }
  if (options.minLeafKinds !== undefined) {
    expect(sampleByKind.size).toBeGreaterThanOrEqual(options.minLeafKinds);
  }
  for (const sample of sampleByKind.values()) {
    const proof = await runGetTransparencyInclusionProofWorkflow(db, {
      leafIndex: sample.leafIndex,
      logId: provisioned.logId,
      treeSize: cp.signedTreeSize,
    });
    expect(
      verifyRfc6962InclusionProof({
        auditPath: proof.auditPath,
        expectedRoot: cp.signedCheckpoint.logRoot,
        leafHash: sample.leafHash,
        leafIndex: sample.leafIndex,
        treeSize: cp.signedTreeSize,
      }),
    ).toBe(true);
  }
  return entries;
}

/**
 * Parses all leaves matching `(leafKind, objectKey)` and verifies consecutive
 * `counter` progression and exact `prevHash -> commitmentHash` linkage.
 */
function expectChainedTransparencyLeaves(input: {
  readonly commitmentField: string;
  readonly counterField: string;
  readonly entries: readonly SequencedTransparencyEntryRow[];
  readonly expectedCounters: readonly number[];
  readonly leafKind: string;
  readonly objectKey: string;
}): void {
  const matched = input.entries
    .filter(
      (entry) =>
        entry.leafKind === input.leafKind &&
        entry.objectKey === input.objectKey,
    )
    .map(
      (entry) =>
        JSON.parse(entry.canonicalLeafJson) as Record<string, unknown> & {
          readonly prevHash: string | null;
        },
    );
  expect(matched.map((leaf) => leaf[input.counterField])).toEqual([
    ...input.expectedCounters,
  ]);
  for (let index = 0; index < matched.length; index += 1) {
    const current = matched[index];
    if (!current) continue;
    if (index === 0) {
      expect(current.prevHash).toBeNull();
    } else {
      const previous = matched[index - 1];
      if (!previous) continue;
      expect<unknown>(current.prevHash).toBe(previous[input.commitmentField]);
    }
  }
}

export function expectChainedLeafKind(
  entries: readonly SequencedTransparencyEntryRow[],
  spec:
    | {
        readonly expected: readonly number[];
        readonly kind: "access_manifest_head";
        readonly objectId: string;
        readonly objectKind: "container" | "document";
        readonly organizationId: string;
      }
    | {
        readonly documentId: string;
        readonly expected: readonly number[];
        readonly kind: "document_content_key_bundle";
        readonly organizationId: string;
      }
    | {
        readonly expected: readonly number[];
        readonly kind: "principal_policy_head";
        readonly organizationId: string;
        readonly principalId: string;
        readonly principalType: "group" | "organization";
      }
    | {
        readonly expected: readonly number[];
        readonly kind: "user_device_state_head";
        readonly userId: string;
      },
): void {
  const descriptor =
    spec.kind === "access_manifest_head"
      ? {
          commitmentField: "manifestHash",
          counterField: "epoch",
          objectKey: `manifest:${spec.objectKind}:${spec.organizationId}:${spec.objectId}`,
        }
      : spec.kind === "document_content_key_bundle"
        ? {
            commitmentField: "bundleHash",
            counterField: "contentKeyEpoch",
            objectKey: `dek:${spec.organizationId}:${spec.documentId}`,
          }
        : spec.kind === "principal_policy_head"
          ? {
              commitmentField: "stateHash",
              counterField: "policyVersion",
              objectKey: `principal:${spec.principalType}:${spec.organizationId}:${spec.principalId}`,
            }
          : {
              commitmentField: "stateHash",
              counterField: "deviceStateVersion",
              objectKey: `device-chain:${spec.userId}`,
            };
  expectChainedTransparencyLeaves({
    ...descriptor,
    entries,
    expectedCounters: spec.expected,
    leafKind: spec.kind,
  });
}
