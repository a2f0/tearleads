import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { createGroupRequest } from "../../../test/helpers/organizationGroup";
import { buildOrganizationGroupDeletionRequest } from "../../../test/helpers/principalPolicy";
import { loadDefaultOrganization } from "../../../test/helpers/principals/compoundPolicyFixtures";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  buildCustomGroupPolicyCommitBody,
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { authorDeviceChange } from "../../../test/helpers/userDeviceChain";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../../services/transparency/proofAttachment";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import {
  buildTransparencyProofEnvelope,
  MAX_ENVELOPE_REQUIRED_LEAVES,
} from "../../workflows/transparency/proofEnvelope";
import {
  digestTag,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 5 mutation proof resilience and leaf-cap bounds", () => {
  test("quarantined post-commit leaves return 503 (never 4xx) across group create, policy-commit, group delete, and device-state commit", async () => {
    const { app } = await createWitnessedTransparencyRouteApp(
      "s5-quarantine-503",
      0x71,
    );
    // Register Alice outside the active transparency log so her org policy v1
    // and device state v1 are not logged in this log. Every subsequent v2+
    // committed mutation enqueues a successor leaf with non-null prevHash that
    // the sequencer quarantines, triggering a post-commit TransparencyLogError
    // with status 409 inside proof assembly.
    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const org = await loadDefaultOrganization(alice.userId);

    // 1. POST /organizations/:orgId/groups commits, then quarantined leaf -> 503 (never 409).
    const groupId = crypto.randomUUID();
    const createBody = await createGroupRequest({
      actor: alice,
      groupId,
      includeActorAsAdmin: true,
      name: "QuarantineTest",
    });
    const createRes = await app.request(
      `/organizations/${org.organizationId}/groups`,
      {
        body: JSON.stringify(createBody),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(createRes.status, await createRes.clone().text()).toBe(503);

    // 2. PUT /organizations/:orgId/groups/:groupId/policy-commit commits, then quarantined leaf -> 503.
    const commitPolBody = await buildCustomGroupPolicyCommitBody({
      actor: alice,
      groupId,
      org,
      orgSignedAt: "2026-12-29T13:10:01.000Z",
      signedAt: "2026-12-29T13:10:00.000Z",
    });
    const commitPolRes = await app.request(
      `/organizations/${org.organizationId}/groups/${groupId}/policy-commit`,
      {
        body: JSON.stringify(commitPolBody),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "PUT",
      },
    );
    expect(commitPolRes.status, await commitPolRes.clone().text()).toBe(503);

    // 3. DELETE /organizations/:orgId/groups/:groupId commits, then quarantined leaf -> 503.
    const delBody = await buildOrganizationGroupDeletionRequest({
      actor: alice,
      groupId,
      organizationId: org.organizationId,
    });
    const delRes = await app.request(
      `/organizations/${org.organizationId}/groups/${groupId}`,
      {
        body: JSON.stringify(delBody),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "DELETE",
      },
    );
    expect(delRes.status, await delRes.clone().text()).toBe(503);

    // 4. PUT /auth/device-state commits, then quarantined leaf -> 503.
    const v2Device = await authorDeviceChange(alice, {
      add: generateUserDeviceKeys(),
      signedAt: "2026-12-29T13:15:00.000Z",
    });
    const devRes = await app.request("/auth/device-state", {
      body: JSON.stringify(v2Device.bundle),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "PUT",
    });
    expect(devRes.status, await devRes.clone().text()).toBe(503);
  });

  test("caps inline container manifests at MAX_ENVELOPE_REQUIRED_LEAVES while keeping every principal policy head and avoiding 400", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "s5-manifest-cap",
      0x75,
    );
    const alice = await registerActorInTransparencyLog(provisioned.logId);
    const org = await loadDefaultOrganization(alice.userId);
    const orgState = await getCurrentPrincipalState(
      "organization",
      org.organizationId,
      db,
    );
    const adminState = await getCurrentPrincipalState(
      "group",
      org.adminGroupId,
      db,
    );
    invariant(orgState && adminState, "expected seeded org and admin states");

    const overflowCount = MAX_ENVELOPE_REQUIRED_LEAVES + 4;
    const manifestRows = Array.from({ length: overflowCount }, (_, index) => {
      const objectId = crypto.randomUUID();
      const manifestHash = digestTag(
        `cap-manifest-${org.organizationId}-${index}`,
      );
      return {
        epoch: 1,
        eventHash: digestTag(`cap-event-${org.organizationId}-${index}`),
        grantRoot: "a".repeat(64),
        keyTargetHash: "b".repeat(64),
        manifestHash,
        objectId,
        objectKind: "container" as const,
        organizationId: org.organizationId,
        previousManifestHash: null,
        referencedPrincipalHeads: [],
        referencedUserDeviceHeads: [],
        state: {},
        structuralHash: "c".repeat(64),
        version: 1,
      };
    });
    await db.insert(accessManifests).values(manifestRows);
    await enqueuePendingTransparencyLeaves(db, {
      leaves: manifestRows.map((row) => ({
        epoch: row.epoch,
        leafKind: "access_manifest_head" as const,
        manifestHash: row.manifestHash,
        objectId: row.objectId,
        objectKind: "container" as const,
        organizationId: row.organizationId,
        prevHash: null,
      })),
      logId: provisioned.logId,
    });

    const runtime = {
      ...getDefaultApiServiceRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const envelope = await resolvePrincipalPolicyTransparencyProof(runtime, {
      containerManifestHashes: manifestRows.map((row) => row.manifestHash),
      principalRefs: [
        {
          principalId: org.organizationId,
          principalType: "organization",
          stateHash: orgState.stateHash,
        },
        {
          principalId: org.adminGroupId,
          principalType: "group",
          stateHash: adminState.stateHash,
        },
      ],
    });
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T13:20:00.000Z"),
    );

    const bundle = await verifyProofEnvelopeInRust({
      envelope,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(bundle.inclusions).toHaveLength(MAX_ENVELOPE_REQUIRED_LEAVES);

    // Both principal policy heads MUST be included despite the manifest overflow.
    const includedHashes = new Set(bundle.inclusions.map((i) => i.leafHash));
    const expectedOrgLeaf = await prepareCanonicalTransparencyLeaf({
      keyEpoch: orgState.keyEpoch,
      keyFingerprint: orgState.keyFingerprint,
      leafKind: "principal_policy_head",
      organizationId: org.organizationId,
      policyVersion: orgState.version,
      prevHash: orgState.prevStateHash,
      principalId: orgState.principalId,
      principalType: "organization",
      stateHash: orgState.stateHash,
    });
    const expectedAdminLeaf = await prepareCanonicalTransparencyLeaf({
      keyEpoch: adminState.keyEpoch,
      keyFingerprint: adminState.keyFingerprint,
      leafKind: "principal_policy_head",
      organizationId: org.organizationId,
      policyVersion: adminState.version,
      prevHash: adminState.prevStateHash,
      principalId: adminState.principalId,
      principalType: "group",
      stateHash: adminState.stateHash,
    });
    expect(includedHashes.has(expectedOrgLeaf.leafHash)).toBe(true);
    expect(includedHashes.has(expectedAdminLeaf.leafHash)).toBe(true);

    // Sanity-check that overflowing leaves without capping would have thrown 400.
    const overflowRow = manifestRows.at(-1);
    invariant(overflowRow, "expected overflow manifest row");
    const overflowLeaf = await prepareCanonicalTransparencyLeaf({
      epoch: 1,
      leafKind: "access_manifest_head",
      manifestHash: overflowRow.manifestHash,
      objectId: overflowRow.objectId,
      objectKind: "container",
      organizationId: org.organizationId,
      prevHash: null,
    });
    const rawHashes = [...includedHashes, overflowLeaf.leafHash];
    await expect(
      buildTransparencyProofEnvelope({
        db,
        logId: provisioned.logId,
        requiredLeafHashes: rawHashes,
        signingKey: provisioned.signingKey,
      }),
    ).rejects.toThrow(
      "Requested transparency leaf count exceeds proof envelope limit",
    );
  });
});
