import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests, principalStates } from "@tearleads/api-shared/schema";
import {
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containerCreateRequests";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { loadDefaultOrganization } from "../../../test/helpers/principals/compoundPolicyFixtures";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import {
  resolveContainerManifestTransparencyProof,
  resolveWriterProjectionBatchTransparencyProof,
} from "../../services/transparency/objectProofAttachment";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import {
  digestTag,
  provisionTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 6a batch projection quarantine isolation and overflow priority", () => {
  test("mixed container and document writer-projection batches isolate unprovable items as per-item 409 while proving healthy items, and fail closed with 503 on unwitnessed logs", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-batch-iso", 0x91);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const noLogApp = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), transparencyLogId: null },
    });

    const createChildOn = async (
      targetApp: ReturnType<typeof createRouteApp>,
    ) => {
      const containerId = crypto.randomUUID();
      const res = await targetApp.request(
        "/containers/with-metadata-document",
        {
          body: JSON.stringify(
            await withMetadataDocumentForCreate({
              container: await buildCreateRequest({
                containerId,
                parent: root.bundle,
                parentKekState: root.kekState,
                signer: alice,
              }),
              parent: root.bundle,
              signer: alice,
            }),
          ),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        },
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json();
      return {
        containerId,
        metadataDocumentId: body.metadataDocument.id as string,
      };
    };

    // Healthy child created inside the active log; broken child created outside it.
    const healthy = await createChildOn(app);
    const unlogged = await createChildOn(noLogApp);

    // 1. Mixed container batch returns 200: healthy container succeeds with
    //    Rust-verified transparencyProof; unlogged container fails with status 409.
    const containerRes = await app.request(
      "/containers/writer-projections/query",
      {
        body: JSON.stringify({
          containerIds: [healthy.containerId, unlogged.containerId],
          includeMetadataDocument: true,
        }),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(containerRes.status, await containerRes.clone().text()).toBe(200);
    const containerWire = await containerRes.json();
    expect(isQueryContainerWriterProjectionsWireResponse(containerWire)).toBe(
      true,
    );
    const healthyContainerResult = containerWire.results.find(
      (entry: { containerId: string }) =>
        entry.containerId === healthy.containerId,
    );
    const unloggedContainerResult = containerWire.results.find(
      (entry: { containerId: string }) =>
        entry.containerId === unlogged.containerId,
    );
    expect("projection" in healthyContainerResult).toBe(true);
    expect(healthyContainerResult.metadataDocument?.documentId).toBe(
      healthy.metadataDocumentId,
    );
    expect(unloggedContainerResult.failure?.status).toBe(409);
    await verifyProofEnvelopeInRust({
      envelope: containerWire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });

    // 2. Mixed document batch returns 200: healthy document succeeds with
    //    Rust-verified transparencyProof; unlogged document fails with status 409.
    const docRes = await app.request("/documents/writer-projections/query", {
      body: JSON.stringify({
        documentIds: [healthy.metadataDocumentId, unlogged.metadataDocumentId],
      }),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(docRes.status, await docRes.clone().text()).toBe(200);
    const docWire = await docRes.json();
    expect(isQueryDocumentWriterProjectionsWireResponse(docWire)).toBe(true);
    const healthyDocResult = docWire.results.find(
      (entry: { documentId: string }) =>
        entry.documentId === healthy.metadataDocumentId,
    );
    const unloggedDocResult = docWire.results.find(
      (entry: { documentId: string }) =>
        entry.documentId === unlogged.metadataDocumentId,
    );
    expect("projection" in healthyDocResult).toBe(true);
    expect(unloggedDocResult.failure?.status).toBe(409);
    await verifyProofEnvelopeInRust({
      envelope: docWire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });

    // 3. Infrastructure 503 (unwitnessed log) MUST fail the whole batch with 503
    //    and never downgrade into per-item 409 failures.
    const unwitLog = await provisionTestTransparencyLog({
      c2spFillByte: 0x95,
      prefix: "s6a-batch-503",
    });
    const unwitApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: unwitLog.logId,
        transparencySigningKeys: new Map([
          [unwitLog.logId, unwitLog.signingKey],
        ]),
      },
    });
    for (const [path, payload] of [
      [
        "/containers/writer-projections/query",
        { containerIds: [healthy.containerId] },
      ],
      [
        "/documents/writer-projections/query",
        { documentIds: [healthy.metadataDocumentId] },
      ],
    ] as const) {
      const res = await unwitApp.request(path, {
        body: JSON.stringify(payload),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(503);
    }
  });

  test("overflow budgeting keeps primary heads, DEKs, and purge leaves ahead of carried manifests and historical policy payloads", async () => {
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

    // Seed synthetic historical organization policy states exceeding the
    // 1,024-leaf budget so we prove priorityManifestHashes outrank historical
    // organizationPayloads references.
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

    // 1. resolveContainerManifestTransparencyProof caps at 1,024 while keeping
    //    DEK + priorityManifestHashes ahead of overflow carried manifests.
    const containerEnv = await resolveContainerManifestTransparencyProof(
      runtime,
      {
        dekRefs: [rootDekRef],
        manifestHashes: manifestRows.map((row) => row.manifestHash),
        priorityManifestHashes: [root.bundle.manifestHash],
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
    const expectedRootLeaf = await prepareCanonicalTransparencyLeaf({
      epoch: 1,
      leafKind: "access_manifest_head",
      manifestHash: root.bundle.manifestHash,
      objectId: rootManifest.state.containerId,
      objectKind: "container",
      organizationId: org.organizationId,
      prevHash: null,
    });
    expect(containerBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedRootLeaf.leafHash,
    );

    // 2. resolveWriterProjectionBatchTransparencyProof prioritizes primary head
    //    manifests and DEK bundles ahead of >1,024 historical organizationPayloads.
    const batchEnv = await resolveWriterProjectionBatchTransparencyProof(
      runtime,
      {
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
      envelope: batchEnv,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(batchBundle.inclusions).toHaveLength(MAX_ENVELOPE_REQUIRED_LEAVES);
    expect(batchBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedRootLeaf.leafHash,
    );
  });
});
