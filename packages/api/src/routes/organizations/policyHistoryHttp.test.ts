import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalHistoryIndexNodes,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { PrincipalPolicyBundleResponseSchema } from "@tearleads/validators/response";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { seedLongPrincipalHistory } from "../../../test/helpers/principals/longPrincipalHistory";
import { startPrincipalHistoryHttpProbe } from "../../../test/helpers/principals/principalHistoryHttpProbe";
import {
  buildOrganizationGroupDeletionRequest,
  getDefaultOrganizationId,
} from "../../../test/helpers/principals/principalPolicy";
import { clearStoredPolicySnapshotCache } from "../../../test/helpers/principals/principalSnapshotVerificationCache";
import { fetchProjectionPolicyHistoryPages } from "../../../test/helpers/principals/projectionPolicyHistoryPages";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";

test.each([1, 8])(
  "organization policy history serves deleted-group display sources over real HTTP with %i groups",
  async (groupCount) => {
    const actor = createTestUser();
    await registerAndAuthenticateUsers(actor);
    const organizationId = await getDefaultOrganizationId(actor.userId);
    const probe = startPrincipalHistoryHttpProbe();
    const client = new ApiClient(probe.url.origin);
    client.setAuthToken(actor.token);
    try {
      const groupIds = Array.from({ length: groupCount }, () =>
        crypto.randomUUID(),
      );
      const groupId = groupIds[0];
      if (!groupId) throw new Error("Missing test group");
      for (const createdGroupId of groupIds) {
        const created = await client.createOrganizationGroupResult(
          organizationId,
          await createGroupRequest({
            actor,
            groupId: createdGroupId,
            name: `Historical group ${createdGroupId}`,
            includeActorAsAdmin: false,
          }),
        );
        expect(created).toMatchObject({ ok: true });
      }
      const policy = PrincipalPolicyBundleResponseSchema.parse(
        await (await getPolicy(actor, "organization", organizationId)).json(),
      );
      await seedLongPrincipalHistory({ actor, policy, throughVersion: 65 });
      const target = await getCurrentPrincipalState(
        "organization",
        organizationId,
        db,
      );
      if (!target) throw new Error("Missing directory head");
      const deleted = await client.deleteOrganizationGroupResult(
        organizationId,
        groupId,
        await buildOrganizationGroupDeletionRequest({
          actor,
          groupId,
          organizationId,
        }),
      );
      expect(deleted.ok).toBe(true);
      await db.delete(principalHistoryProgress);
      await db.delete(principalHistoryIndexNodes);
      clearPrincipalPolicySignatureCaches();
      clearStoredPolicySnapshotCache();
      const result = await client.getOrganizationPolicyHistoryResult(
        organizationId,
        target.stateHash,
      );
      if (!result.ok) throw new Error(result.message);
      expect(result.data.evidence.organizationPayloads).toHaveLength(33);
      for (const id of groupIds) {
        const source = result.data.evidence.groups.find(
          ({ head }) => head.principalId === id,
        );
        expect(source).toBeDefined();
        if (!source) throw new Error("Missing group source");
        const pages = await fetchProjectionPolicyHistoryPages({
          origin: probe.url.origin,
          source,
          token: actor.token,
        });
        expect(
          pages.some(
            (page) => page.currentState.stateHash === source.head.stateHash,
          ),
        ).toBe(true);
      }
      const older = await client.getOrganizationPolicyHistoryResult(
        organizationId,
        target.stateHash,
        { beforeVersion: 34 },
      );
      expect(older).toMatchObject({
        ok: true,
        data: {
          stateHash: target.stateHash,
          beforeVersion: 34,
          nextBeforeVersion: 2,
        },
      });
      expect(probe.metrics.deadlineFailures).toBe(0);
      expect(probe.metrics.maximumRequestMs).toBeLessThan(15_000);
      expect(probe.metrics.maximumResponseBytes).toBeLessThanOrEqual(
        384 * 1024,
      );
      expect(
        probe.metrics.maximumDatabaseStatementsPerRequest,
      ).toBeLessThanOrEqual(300);
      expect(probe.metrics.requests).toBeLessThanOrEqual(
        20 + 3 * (groupCount - 1),
      );
    } finally {
      await probe.stop();
      console.info(
        "organization-history HTTP metrics",
        groupCount,
        JSON.stringify(probe.metrics),
      );
    }
  },
  60_000,
);
