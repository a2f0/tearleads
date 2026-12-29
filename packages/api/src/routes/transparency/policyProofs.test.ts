import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { computePrincipalStateHash } from "@tearleads/crypto";
import type {
  CommitOrganizationGroupPolicyResponse,
  CreateOrganizationGroupResponse,
  CurrentPrincipalMemberEnvelopesResponse,
  DeleteOrganizationGroupResponse,
  OrganizationPolicyHistoryResponse,
  PrincipalPolicyReadResponse,
  PrincipalPolicySnapshotPageResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { createGroupRequest } from "../../../test/helpers/organizationGroup";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizationMember";
import { withGroupMembershipContainerMutations } from "../../../test/helpers/organizationMembershipGrants";
import {
  buildOrganizationGroupDeletionRequest,
  loadVerifiedPrincipalPolicy,
} from "../../../test/helpers/principalPolicy";
import { signPrincipalStateBundle } from "../../../test/helpers/principalState";
import {
  loadDefaultOrganization,
  signDirectoryPolicySuccessor,
} from "../../../test/helpers/principals/compoundPolicyFixtures";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { loadAuthoritativeOrganizationGroupHeads } from "../../workflows/organizations/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/getCurrentPrincipalPolicy";
import { witnessCurrentFrontierForTest } from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 5 principal and organization policy transparencyProof serving", () => {
  test("serves Rust-verified proofs across policy reads, member envelopes, history, group create/commit/delete, and deleted-group tombstones", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s5-pol", 0x51);
    const alice = await registerActorInTransparencyLog(provisioned.logId);
    const org = await loadDefaultOrganization(alice.userId);

    const fetchVerified = async <T extends { transparencyProof?: unknown }>(
      path: string,
      minInclusions = 1,
    ) => {
      const res = await app.request(path, {
        headers: transparencyAuthHeaders(alice.token),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as T;
      const bundle = await verifyProofEnvelopeInRust({
        envelope: body.transparencyProof,
        minInclusions,
        provisioned,
        witness,
      });
      return { body, bundle };
    };

    // 1. GET /principals/organization/:orgId/policy (full page + conditional unchanged).
    const { body: orgPol, bundle: bOrg1 } =
      await fetchVerified<PrincipalPolicyReadResponse>(
        `/principals/organization/${org.organizationId}/policy`,
      );
    if ("unchanged" in orgPol) {
      throw new Error("expected full policy page");
    }
    const s1 = {
      root: bOrg1.currentCheckpoint.logRoot,
      size: bOrg1.currentCheckpoint.treeSize,
    };
    const pinned = {
      [provisioned.logId]: {
        seenTreeSize: s1.size,
        witnessedTreeSize: s1.size,
      },
    };
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T13:05:00.000Z"),
    );

    const { body: unchanged } =
      await fetchVerified<PrincipalPolicyReadResponse>(
        `/principals/organization/${org.organizationId}/policy?ifVersion=${orgPol.currentState.version}&ifStateHash=${orgPol.currentState.stateHash}`,
      );
    expect("unchanged" in unchanged && unchanged.unchanged).toBe(true);

    // 2. GET /principals/group/:adminsGroupId/policy + /member-envelopes + 503 on missing log.
    const { body: grpPol } = await fetchVerified<PrincipalPolicyReadResponse>(
      `/principals/group/${org.adminGroupId}/policy`,
    );
    if ("unchanged" in grpPol) {
      throw new Error("expected group policy page");
    }

    const envUrl = `/principals/group/${org.adminGroupId}/policy/member-envelopes?stateHash=${grpPol.currentState.stateHash}`;
    await fetchVerified<CurrentPrincipalMemberEnvelopesResponse>(envUrl);

    const badLogApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: "transparency.tearleads.com/v1/test/missing-pol-log",
      },
    });
    expect(
      (
        await badLogApp.request(envUrl, {
          headers: transparencyAuthHeaders(alice.token),
        })
      ).status,
    ).toBe(503);

    // 3. POST /organizations/:orgId/groups (proves BOTH new group v1 + org v2).
    const groupId = crypto.randomUUID();
    const createBody = await createGroupRequest({
      actor: alice,
      groupId,
      includeActorAsAdmin: true,
      name: "Auditors",
    });
    const createRes = await app.request(
      `/organizations/${org.organizationId}/groups`,
      {
        body: JSON.stringify(createBody),
        headers: transparencyAuthHeaders(alice.token, pinned, true),
        method: "POST",
      },
    );
    expect(createRes.status, await createRes.clone().text()).toBe(200);
    const created = (await createRes.json()) as CreateOrganizationGroupResponse;
    const bCreate = await verifyProofEnvelopeInRust({
      envelope: created.transparencyProof,
      minInclusions: 2,
      pinnedSeen: s1,
      pinnedWitnessed: s1,
      provisioned,
      witness,
    });
    expect(bCreate.clientConsistencyProof.length).toBeGreaterThan(0);

    // 4. PUT /organizations/:orgId/groups/:groupId/policy-commit (group v2 + org v3).
    const customState = await getCurrentPrincipalState("group", groupId, db);
    invariant(customState, "expected custom group state");
    const customBundle = await getPrincipalPolicyForStateWithExecutor(
      db,
      customState,
    );
    const nextGroupPolicy = await signPrincipalStateBundle({
      encapsulationPublicKey: customState.encapsulationPublicKey,
      externalAuthority: null,
      grants: customBundle.currentGrants,
      keyEpoch: customState.keyEpoch,
      keyFingerprint: customState.keyFingerprint,
      memberEnvelopes: customBundle.currentMemberEnvelopes.envelopes,
      members: customBundle.currentProjection.map(({ userId }) => ({ userId })),
      payloadCiphertext: customBundle.currentPayload.ciphertext,
      prevStateHash: customState.stateHash,
      principalId: groupId,
      principalType: "group",
      projection: customBundle.currentProjection,
      signedAt: "2026-12-29T13:06:00.000Z",
      signerUserId: alice.userId,
      signerUserKeyFingerprint: alice.fingerprint,
      signingPrivateKey: alice.signing.signingPrivateKey,
      version: customState.version + 1,
    });
    const nextGroupHead = {
      keyEpoch: nextGroupPolicy.state.keyEpoch,
      keyFingerprint: nextGroupPolicy.state.keyFingerprint,
      principalId: groupId,
      principalType: "group" as const,
      stateHash: await computePrincipalStateHash(nextGroupPolicy.state),
      version: nextGroupPolicy.state.version,
    };
    const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
      executor: db,
      organizationId: org.organizationId,
    });
    const { organizationPolicy, previousOrganizationStateHash } =
      await signDirectoryPolicySuccessor({
        actor: alice,
        groupHeads: currentHeads.map((head) =>
          head.principalId === groupId ? nextGroupHead : head,
        ),
        organization: org,
        signedAt: "2026-12-29T13:06:01.000Z",
      });
    const commitPolRes = await app.request(
      `/organizations/${org.organizationId}/groups/${groupId}/policy-commit`,
      {
        body: JSON.stringify({
          groupPolicy: await withGroupMembershipContainerMutations({
            actor: alice,
            currentPolicy: await loadVerifiedPrincipalPolicy(
              db,
              "group",
              groupId,
            ),
            signedState: nextGroupPolicy,
          }),
          organizationPolicy,
          previousGroupStateHash: customState.stateHash,
          previousOrganizationStateHash,
        }),
        headers: transparencyAuthHeaders(alice.token, pinned, true),
        method: "PUT",
      },
    );
    expect(commitPolRes.status, await commitPolRes.clone().text()).toBe(200);
    const committedPol =
      (await commitPolRes.json()) as CommitOrganizationGroupPolicyResponse;
    await verifyProofEnvelopeInRust({
      envelope: committedPol.transparencyProof,
      minInclusions: 2,
      pinnedSeen: s1,
      pinnedWitnessed: s1,
      provisioned,
      witness,
    });

    // 5. GET /organizations/:orgId/policy-history + GET /principals/history (full + knownStateHash).
    const { body: orgHist } =
      await fetchVerified<OrganizationPolicyHistoryResponse>(
        `/organizations/${org.organizationId}/policy-history?stateHash=${committedPol.organizationPolicy.head.stateHash}`,
      );
    const grantSource = orgHist.evidence.organization;
    invariant(grantSource, "expected organization history grant");

    const { body: projHist } =
      await fetchVerified<PrincipalPolicySnapshotPageResponse>(
        `/principals/history?grant=${encodeURIComponent(grantSource.grant)}`,
        2,
      );
    expect(projHist.currentState).not.toBeNull();

    const { body: projKnown } =
      await fetchVerified<PrincipalPolicySnapshotPageResponse>(
        `/principals/history?grant=${encodeURIComponent(grantSource.grant)}&knownStateHash=${grantSource.head.stateHash}`,
        2,
      );
    expect(projKnown.currentState).toBeNull();

    // 6. DELETE /organizations/:orgId/groups/:groupId + deleted-group tombstone lookup.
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
    expect(delRes.status, await delRes.clone().text()).toBe(200);
    const deleted = (await delRes.json()) as DeleteOrganizationGroupResponse;
    await verifyProofEnvelopeInRust({
      envelope: deleted.transparencyProof,
      minInclusions: 1,
      provisioned,
      witness,
    });

    // Deleted group's historical grant still resolves organizationId via
    // organization_group_tombstones and produces a valid transparency proof.
    const deletedGroupGrant = orgHist.evidence.groups.find(
      (entry) => entry.head.principalId === groupId,
    );
    invariant(deletedGroupGrant, "expected deleted group history grant");
    await fetchVerified<PrincipalPolicySnapshotPageResponse>(
      `/principals/history?grant=${encodeURIComponent(deletedGroupGrant.grant)}`,
      2,
    );
  });

  test("policy-commit revokes unverified sessions and publishes access events even when transparency proof assembly fails, and retry succeeds with verified proof", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s5-pol-fail", 0x52);
    const alice = await registerActorInTransparencyLog(provisioned.logId);
    const bob = await registerActorInTransparencyLog(provisioned.logId);
    const org = await loadDefaultOrganization(alice.userId);
    const bobOrg = await loadDefaultOrganization(bob.userId);

    // Enroll Bob, require 2FA, then disable Bob via policy-commit through `app`
    // so every policy version in the chain is logged continuously into
    // `provisioned.logId`, then open an unverified Bob session while disabled.
    const appRequest = (path: string, init: RequestInit) =>
      app.request(path, init);
    await addMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: org.organizationId,
      request: appRequest,
    });
    const reqTwoFactorRes = await app.request(
      `/organizations/${org.organizationId}/roster/${bob.userId}/two-factor`,
      {
        body: JSON.stringify({ required: true }),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "PUT",
      },
    );
    expect(reqTwoFactorRes.status).toBe(200);
    await removeMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: org.organizationId,
      request: appRequest,
    });
    await authenticate(bob);
    const preReactivationToken = bob.token;
    expect(
      (
        await app.request(
          `/organizations/${bobOrg.organizationId}/read-model`,
          {
            headers: transparencyAuthHeaders(preReactivationToken),
          },
        )
      ).status,
    ).toBe(200);

    // Submit the reactivation policy-commit through an app that uses the real
    // active log (so the policy transaction commits and enqueues its leaves),
    // but has no signing key configured so read-your-writes proof draining
    // fails with 503 after commit.
    const published: PublishedRealtimeEvent[] = [];
    const brokenLogApp = createRouteApp({
      publish: async (event) => {
        published.push(event);
      },
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: provisioned.logId,
        transparencySigningKeys: new Map(),
      },
    });
    const captured: {
      readonly init: RequestInit;
      readonly path: string;
      readonly status: number;
    }[] = [];
    await expect(
      addMemberGroupUser({
        actor: alice,
        memberUserId: bob.userId,
        organizationId: org.organizationId,
        request: async (path, init) => {
          const response = await brokenLogApp.request(path, init);
          captured.push({ init, path, status: response.status });
          return response;
        },
      }),
    ).rejects.toThrow("503");

    const failedCommit = captured[0];
    invariant(failedCommit, "expected captured policy-commit request");
    expect(failedCommit.status).toBe(503);
    // Unverified pre-reactivation session MUST already be revoked, and realtime
    // principal_access_changed notifications MUST already have been published.
    expect(
      (
        await app.request(
          `/organizations/${bobOrg.organizationId}/read-model`,
          {
            headers: transparencyAuthHeaders(preReactivationToken),
          },
        )
      ).status,
    ).toBe(401);
    expect(
      published.some((event) => event.type === "principal_access_changed"),
    ).toBe(true);

    // Retrying the exact committed policy-commit against the healthy witnessed
    // app replays cleanly and returns a Rust-verified transparencyProof.
    const retryRes = await app.request(failedCommit.path, failedCommit.init);
    expect(retryRes.status, await retryRes.clone().text()).toBe(200);
    const retryBody =
      (await retryRes.json()) as CommitOrganizationGroupPolicyResponse;
    await verifyProofEnvelopeInRust({
      envelope: retryBody.transparencyProof,
      minInclusions: 2,
      provisioned,
      witness,
    });
  });
});
