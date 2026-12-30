import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifests,
  documentContentKeyEpochs,
  principalStates,
} from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { loadDefaultOrganization } from "../../../test/helpers/principals/compoundPolicyFixtures";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import {
  type ListedAttachmentForProof,
  resolveAttachmentListWithTransparencyProof,
} from "../../services/transparency/attachmentProofAttachment";
import {
  resolveContainerManifestTransparencyProof,
  resolveWriterProjectionBatchWithTransparencyProof,
} from "../../services/transparency/objectProofAttachment";
import { computeAttachmentSlotIdHash } from "../../workflows/transparency/activeLog";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import {
  drainTransparencyLogForEnvelope,
  MAX_ENVELOPE_REQUIRED_LEAVES,
} from "../../workflows/transparency/proofEnvelope";
import {
  digestTag,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 6a overflow leaf-budget priority", () => {
  test("keeps purge proofs, DEK bundles, and primary head manifests ahead of >1,024 carried manifests and historical policy payloads", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-overflow", 0x97);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const rootManifest = asVerifiedContainerManifest(root.bundle);
    const org = await loadDefaultOrganization(alice.userId);
    const orgState = await getCurrentPrincipalState(
      "organization",
      org.organizationId,
      db,
    );
    invariant(orgState, "expected seeded org policy");
    const [orgStateRow] = await db
      .select()
      .from(principalStates)
      .where(
        and(
          eq(principalStates.principalType, "organization"),
          eq(principalStates.principalId, org.organizationId),
          eq(principalStates.stateHash, orgState.stateHash),
        ),
      )
      .limit(1);
    invariant(orgStateRow, "expected seeded org policy row");

    const overflowCount = MAX_ENVELOPE_REQUIRED_LEAVES + 4;
    const manifestRows = Array.from({ length: overflowCount }, (_, index) => ({
      epoch: 1,
      eventHash: digestTag(`s6a-ovf-ev-${org.organizationId}-${index}`),
      grantRoot: "a".repeat(64),
      keyTargetHash: "b".repeat(64),
      manifestHash: digestTag(`s6a-ovf-mf-${org.organizationId}-${index}`),
      objectId: crypto.randomUUID(),
      objectKind: "container" as const,
      organizationId: org.organizationId,
      previousManifestHash: null,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
      state: {},
      structuralHash: "c".repeat(64),
      version: 1,
    }));
    await db.insert(accessManifests).values(manifestRows);

    const historicalPolicyRows: (typeof principalStates.$inferInsert)[] = [];
    let prevPolicyHash = orgState.stateHash;
    for (let index = 0; index < overflowCount; index += 1) {
      const version = orgState.version + 1 + index;
      const stateHash = digestTag(
        `s6a-ovf-pol-${org.organizationId}-${version}`,
      );
      historicalPolicyRows.push({
        ...orgStateRow,
        id: crypto.randomUUID(),
        prevStateHash: prevPolicyHash,
        stateHash,
        version,
      });
      prevPolicyHash = stateHash;
    }
    await db.insert(principalStates).values(historicalPolicyRows);

    // Seed a real logged container.delete purge_proof for the first overflow
    // container so we can pass both `purgeLeaves` and `containerDeletions`.
    const deletedRow = manifestRows[0];
    invariant(deletedRow, "expected seeded container manifest row");
    const [existingEventRow] = await db
      .select()
      .from(accessEvents)
      .where(eq(accessEvents.organizationId, org.organizationId))
      .limit(1);
    invariant(existingEventRow, "expected seeded access event row");
    const purgeEventHash = digestTag(`s6a-ovf-del-${deletedRow.objectId}`);
    await db.insert(accessEvents).values({
      ...existingEventRow,
      dependencyManifestHashes: [deletedRow.manifestHash],
      eventHash: purgeEventHash,
      eventId: crypto.randomUUID(),
      eventType: "container.delete",
      id: crypto.randomUUID(),
      objectId: deletedRow.objectId,
      objectKind: "container",
      organizationId: org.organizationId,
      previousManifestHash: deletedRow.manifestHash,
    });
    const purgeLeaf = {
      eventHash: purgeEventHash,
      leafKind: "purge_proof" as const,
      objectId: deletedRow.objectId,
      objectKind: "container" as const,
      organizationId: org.organizationId,
      prevHash: deletedRow.manifestHash,
      sourceContainerId: null,
    };

    await enqueuePendingTransparencyLeaves(db, {
      leaves: [
        ...manifestRows.map((row) => ({
          epoch: row.epoch,
          leafKind: "access_manifest_head" as const,
          manifestHash: row.manifestHash,
          objectId: row.objectId,
          objectKind: "container" as const,
          organizationId: row.organizationId,
          prevHash: null,
        })),
        purgeLeaf,
        ...historicalPolicyRows.map((row) => ({
          keyEpoch: row.keyEpoch,
          keyFingerprint: row.keyFingerprint,
          leafKind: "principal_policy_head" as const,
          organizationId: org.organizationId,
          policyVersion: row.version,
          prevHash: row.prevStateHash ?? null,
          principalId: row.principalId,
          principalType: "organization" as const,
          stateHash: row.stateHash,
        })),
      ],
      logId: provisioned.logId,
    });

    const runtime = {
      ...getDefaultApiServiceRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const rootDekRef = {
      contentKeyEpoch: 1,
      documentId: rootManifest.state.metadataDocumentId,
    };
    const [rootDekRow] = await db
      .select()
      .from(documentContentKeyEpochs)
      .where(
        and(
          eq(documentContentKeyEpochs.documentId, rootDekRef.documentId),
          eq(documentContentKeyEpochs.contentKeyEpoch, 1),
        ),
      )
      .limit(1);
    invariant(rootDekRow, "expected root metadata DEK row");

    const expectedPurgeHash = (
      await prepareCanonicalTransparencyLeaf(purgeLeaf)
    ).leafHash;
    const expectedDekHash = (
      await prepareCanonicalTransparencyLeaf({
        bundleHash: rootDekRow.bundleHash,
        contentKeyCommitment: rootDekRow.contentKeyCommitment,
        contentKeyEpoch: rootDekRow.contentKeyEpoch,
        documentId: rootDekRow.documentId,
        leafKind: "document_content_key_bundle",
        linkSetManifestHash: rootDekRow.signedBundle.linkSetManifestHash,
        organizationId: rootDekRow.signedBundle.organizationId,
        prevHash: null,
      })
    ).leafHash;
    const expectedRootManifestHash = (
      await prepareCanonicalTransparencyLeaf({
        epoch: 1,
        leafKind: "access_manifest_head",
        manifestHash: root.bundle.manifestHash,
        objectId: rootManifest.state.containerId,
        objectKind: "container",
        organizationId: org.organizationId,
        prevHash: null,
      })
    ).leafHash;

    // 1. resolveContainerManifestTransparencyProof retains purge + DEK + primary
    //    manifest ahead of >1,024 overflow carried manifests.
    const containerEnv = await resolveContainerManifestTransparencyProof(
      runtime,
      {
        dekRefs: [rootDekRef],
        manifestHashes: manifestRows.map((row) => row.manifestHash),
        priorityManifestHashes: [root.bundle.manifestHash],
        purgeLeaves: [purgeLeaf],
      },
    );
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T14:25:00.000Z"),
    );
    const containerBundle = await verifyProofEnvelopeInRust({
      envelope: containerEnv,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(containerBundle.inclusions).toHaveLength(
      MAX_ENVELOPE_REQUIRED_LEAVES,
    );
    const containerHashes = new Set(
      containerBundle.inclusions.map((i) => i.leafHash),
    );
    expect(containerHashes.has(expectedPurgeHash)).toBe(true);
    expect(containerHashes.has(expectedDekHash)).toBe(true);
    expect(containerHashes.has(expectedRootManifestHash)).toBe(true);

    // 2. resolveWriterProjectionBatchWithTransparencyProof retains purge + DEK +
    //    primary manifest ahead of >1,024 historical organizationPayloads and
    //    attaches `previousStateHash` onto overflow policy entries.
    const batchResult = await resolveWriterProjectionBatchWithTransparencyProof(
      runtime,
      {
        containerDeletions: [
          {
            containerId: deletedRow.objectId,
            organizationId: org.organizationId,
            prevHash: deletedRow.manifestHash,
          },
        ],
        dekRefs: [rootDekRef],
        manifestHashes: manifestRows.map((row) => row.manifestHash),
        policyEvidenceByOrganization: {
          [org.organizationId]: {
            groups: [],
            organization: {
              grant: "stub",
              head: {
                keyEpoch: orgState.keyEpoch,
                keyFingerprint: orgState.keyFingerprint,
                principalId: org.organizationId,
                principalType: "organization",
                stateHash: orgState.stateHash,
                version: orgState.version,
              },
            },
            organizationPayloads: historicalPolicyRows.map((row) => ({
              payload: null,
              reference: {
                keyEpoch: row.keyEpoch,
                keyFingerprint: row.keyFingerprint,
                principalId: row.principalId,
                principalType: "organization",
                stateHash: row.stateHash,
                version: row.version,
              },
            })),
          },
        },
        priorityManifestHashes: [root.bundle.manifestHash],
      },
    );
    const batchBundle = await verifyProofEnvelopeInRust({
      envelope: batchResult.transparencyProof,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(batchBundle.inclusions).toHaveLength(MAX_ENVELOPE_REQUIRED_LEAVES);
    const batchHashes = new Set(batchBundle.inclusions.map((i) => i.leafHash));
    expect(batchHashes.has(expectedPurgeHash)).toBe(true);
    expect(batchHashes.has(expectedDekHash)).toBe(true);
    expect(batchHashes.has(expectedRootManifestHash)).toBe(true);
    const enrichedOrgPayloads =
      batchResult.policyEvidenceByOrganization[org.organizationId]
        ?.organizationPayloads ?? [];
    const lastOverflowRow = historicalPolicyRows.at(-1);
    const lastEnriched = enrichedOrgPayloads.at(-1);
    expect(lastEnriched?.previousStateHash).toBe(
      lastOverflowRow?.prevStateHash,
    );
    expect(enrichedOrgPayloads[0]?.previousStateHash).toBeUndefined();

    // 3. resolveAttachmentListWithTransparencyProof proves first 1,024 inline
    //    and attaches `previousEventHash` onto >1,024 overflow attachments
    //    (including replacement binds and post-detach re-binds).
    const attDocId = crypto.randomUUID();
    const attDocMh = root.bundle.manifestHash;
    const totalAtts = MAX_ENVELOPE_REQUIRED_LEAVES + 2;
    const attLeaves = [];
    const listedAttachments: ListedAttachmentForProof[] = [];
    for (let i = 0; i < totalAtts; i += 1) {
      const slotId = `ovf-slot-${i}`;
      const slotIdHash = computeAttachmentSlotIdHash(
        org.organizationId,
        attDocId,
        slotId,
      );
      const bindingId = crypto.randomUUID();
      const blobId = crypto.randomUUID();
      const isReplacement = i === MAX_ENVELOPE_REQUIRED_LEAVES;
      const isPostDetachRebind = i === MAX_ENVELOPE_REQUIRED_LEAVES + 1;
      const priorBindId = isReplacement ? crypto.randomUUID() : null;
      let prevEventHash: string | null = null;
      if (isReplacement || isPostDetachRebind) {
        const priorBindEv = digestTag(`ovf-att-prior-bind-${attDocId}-${i}`);
        const priorBindingUuid = priorBindId ?? crypto.randomUUID();
        const priorBlobId = crypto.randomUUID();
        attLeaves.push({
          bindingId: priorBindingUuid,
          blobId: priorBlobId,
          documentId: attDocId,
          documentManifestHash: attDocMh,
          eventHash: priorBindEv,
          eventType: "attachment.bind" as const,
          leafKind: "attachment_binding_event" as const,
          organizationId: org.organizationId,
          prevHash: null,
          previousBindingId: null,
          slotIdHash,
        });
        if (isPostDetachRebind) {
          const detachEv = digestTag(`ovf-att-detach-${attDocId}-${i}`);
          attLeaves.push({
            bindingId: priorBindingUuid,
            blobId: priorBlobId,
            documentId: attDocId,
            documentManifestHash: attDocMh,
            eventHash: detachEv,
            eventType: "attachment.detach" as const,
            leafKind: "attachment_binding_event" as const,
            organizationId: org.organizationId,
            prevHash: priorBindEv,
            previousBindingId: null,
            slotIdHash,
          });
          prevEventHash = detachEv;
        } else {
          prevEventHash = priorBindEv;
        }
      }
      const eventHash = digestTag(`ovf-att-ev-${attDocId}-${i}`);
      attLeaves.push({
        bindingId,
        blobId,
        documentId: attDocId,
        documentManifestHash: attDocMh,
        eventHash,
        eventType: "attachment.bind" as const,
        leafKind: "attachment_binding_event" as const,
        organizationId: org.organizationId,
        prevHash: prevEventHash,
        previousBindingId: priorBindId,
        slotIdHash,
      });
      listedAttachments.push({
        bindingEvent: { body: {}, event: {}, eventHash },
        bindingId,
        blobId,
        blobKekTargets: {
          activeBindingIds: [bindingId],
          blobAccessManifestHash: digestTag(`bam-${i}`),
          blobId,
          blobKeyTargetHash: digestTag(`bkt-${i}`),
          documentManifestHashes: [attDocMh],
          linkedContainerKeyEpochIds: [],
          linkedContainerManifestHashes: [],
          organizationId: org.organizationId,
          targets: [],
        },
        documentManifestHash: attDocMh,
        previousBindingId: priorBindId,
        slotId,
      });
    }
    await enqueuePendingTransparencyLeaves(db, {
      leaves: attLeaves.slice(0, MAX_ENVELOPE_REQUIRED_LEAVES),
      logId: provisioned.logId,
    });
    await drainTransparencyLogForEnvelope(
      { db, signingKey: provisioned.signingKey },
      provisioned.logId,
    );
    const beforeOverflow = await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T14:26:00.000Z"),
    );
    // Queue overflow leaves after the inline 1,024 are already sequenced so
    // draining overflow before building the envelope is required for treeSize
    // to cover follow-up /proofs/inclusion lookups.
    await enqueuePendingTransparencyLeaves(db, {
      leaves: attLeaves.slice(MAX_ENVELOPE_REQUIRED_LEAVES),
      logId: provisioned.logId,
    });
    const attResult = await resolveAttachmentListWithTransparencyProof(
      runtime,
      { attachments: listedAttachments, documentId: attDocId },
    );
    expect(attResult.transparencyProof?.logs[0]?.inclusions).toHaveLength(
      MAX_ENVELOPE_REQUIRED_LEAVES,
    );
    expect(
      attResult.transparencyProof?.logs[0]?.currentCheckpoint.treeSize,
    ).toBeGreaterThanOrEqual(beforeOverflow.treeSize + 2);
    expect(attResult.attachments).toHaveLength(totalAtts);
    expect(
      Reflect.get(attResult.attachments[0] ?? {}, "previousEventHash"),
    ).toBeUndefined();
    expect(
      Reflect.get(
        attResult.attachments[MAX_ENVELOPE_REQUIRED_LEAVES] ?? {},
        "previousEventHash",
      ),
    ).toBe(
      digestTag(
        `ovf-att-prior-bind-${attDocId}-${MAX_ENVELOPE_REQUIRED_LEAVES}`,
      ),
    );
    expect(
      Reflect.get(
        attResult.attachments[MAX_ENVELOPE_REQUIRED_LEAVES + 1] ?? {},
        "previousEventHash",
      ),
    ).toBe(
      digestTag(
        `ovf-att-detach-${attDocId}-${MAX_ENVELOPE_REQUIRED_LEAVES + 1}`,
      ),
    );
  });
});
