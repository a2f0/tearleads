import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { authorDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { loadDefaultOrganization } from "../../../test/helpers/principals/compoundPolicyFixtures";
import { buildOrganizationGroupDeletionRequest } from "../../../test/helpers/principals/principalPolicy";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  buildCustomGroupPolicyCommitBody,
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { resolveContainerManifestTransparencyProof } from "../../services/transparency/objectProofAttachment";
import {
  resolvePrincipalPolicyTransparencyProof,
  resolveServiceTransparencyProof,
  TransparencyProofServiceError,
} from "../../services/transparency/proofAttachment";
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

    const sendMutation = async (
      method: "DELETE" | "POST" | "PUT",
      path: string,
      payload: unknown,
    ) => {
      const response = await app.request(path, {
        body: JSON.stringify(payload),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method,
      });
      expect(response.status, await response.clone().text()).toBe(503);
    };

    // 1. POST /organizations/:orgId/groups commits, then quarantined leaf -> 503 (never 409).
    const groupId = crypto.randomUUID();
    await sendMutation(
      "POST",
      `/organizations/${org.organizationId}/groups`,
      await createGroupRequest({
        actor: alice,
        groupId,
        includeActorAsAdmin: true,
        name: "QuarantineTest",
      }),
    );

    // 2. PUT /organizations/:orgId/groups/:groupId/policy-commit commits, then quarantined leaf -> 503.
    await sendMutation(
      "PUT",
      `/organizations/${org.organizationId}/groups/${groupId}/policy-commit`,
      await buildCustomGroupPolicyCommitBody({
        actor: alice,
        groupId,
        org,
        orgSignedAt: "2026-12-29T13:10:01.000Z",
        signedAt: "2026-12-29T13:10:00.000Z",
      }),
    );

    // 3. DELETE /organizations/:orgId/groups/:groupId commits, then quarantined leaf -> 503.
    await sendMutation(
      "DELETE",
      `/organizations/${org.organizationId}/groups/${groupId}`,
      await buildOrganizationGroupDeletionRequest({
        actor: alice,
        groupId,
        organizationId: org.organizationId,
      }),
    );

    // 4. PUT /auth/device-state commits, then quarantined leaf -> 503.
    const v2Device = await authorDeviceChange(alice, {
      add: generateUserDeviceKeys(),
      signedAt: "2026-12-29T13:15:00.000Z",
    });
    await sendMutation("PUT", "/auth/device-state", v2Device.bundle);
  });

  test("caps inline container manifests at MAX_ENVELOPE_REQUIRED_LEAVES while keeping every principal policy head and avoiding 400", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s5-manifest-cap", 0x75);
    const alice = await registerActorInTransparencyLog(app);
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
    for (const state of [orgState, adminState]) {
      const prepared = await prepareCanonicalTransparencyLeaf({
        keyEpoch: state.keyEpoch,
        keyFingerprint: state.keyFingerprint,
        leafKind: "principal_policy_head",
        organizationId: org.organizationId,
        policyVersion: state.version,
        prevHash: state.prevStateHash,
        principalId: state.principalId,
        principalType: state.principalType,
        stateHash: state.stateHash,
      });
      expect(includedHashes.has(prepared.leafHash)).toBe(true);
    }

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

  test("postCommit normalizes non-TransparencyLogError preparation and storage failures to 503 with cause", async () => {
    const { provisioned } = await createWitnessedTransparencyRouteApp(
      "s6a-postcommit-wrap",
      0x79,
    );
    const runtime = {
      ...getDefaultApiServiceRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };

    // 1. Canonical leaf validation error inside prepareCanonicalTransparencyLeaf
    //    (not a TransparencyLogError) must normalize to 503 under postCommit.
    let prepError: unknown;
    try {
      await resolveServiceTransparencyProof(
        runtime,
        [
          {
            epoch: 0,
            leafKind: "access_manifest_head",
            manifestHash: "not-a-valid-sha256",
            objectId: crypto.randomUUID(),
            objectKind: "container",
            organizationId: crypto.randomUUID(),
            prevHash: null,
          },
        ],
        { postCommit: true },
      );
    } catch (error) {
      prepError = error;
    }
    expect(prepError).toBeInstanceOf(TransparencyProofServiceError);
    if (prepError instanceof TransparencyProofServiceError) {
      expect(prepError.status).toBe(503);
      expect(prepError.cause).toBeInstanceOf(Error);
    }

    // 2. Unexpected non-transient DB read error inside a post-commit helper
    //    must also normalize to 503 while preserving the underlying cause.
    const dbFailure = new Error("unexpected post-commit read failure");
    const brokenRuntime = {
      ...runtime,
      db: {
        ...runtime.db,
        select: () => {
          throw dbFailure;
        },
      } as typeof runtime.db,
    };
    let storageError: unknown;
    try {
      await resolveContainerManifestTransparencyProof(
        brokenRuntime,
        { priorityManifestHashes: ["a".repeat(64)] },
        { postCommit: true },
      );
    } catch (error) {
      storageError = error;
    }
    expect(storageError).toBeInstanceOf(TransparencyProofServiceError);
    if (storageError instanceof TransparencyProofServiceError) {
      expect(storageError.status).toBe(503);
      expect(storageError.cause).toBe(dbFailure);
    }
  });
});
