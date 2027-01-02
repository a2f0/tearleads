import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalHistoryIndexNodes,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { getOrganizationPolicyHistoryOperation } from "@tearleads/validators/operation";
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
import { requestAfterPrincipalPreparation } from "../../../test/helpers/principals/principalPreparationRequest";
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
    /** Sends a request over HTTP, and repeats it while the API prepares. */
    const send = async (method: string, path: string, body?: object) => {
      const response = await requestAfterPrincipalPreparation(
        `/organizations/${organizationId}/${path}`,
        {
          ...(body ? { body: JSON.stringify(body) } : {}),
          headers: {
            Authorization: `Bearer ${actor.token}`,
            "Content-Type": "application/json",
          },
          method,
        },
        (url, init) => fetch(new URL(url, probe.url.origin), init),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    };
    try {
      const groupIds = Array.from({ length: groupCount }, () =>
        crypto.randomUUID(),
      );
      const groupId = groupIds[0];
      if (!groupId) throw new Error("Missing test group");
      for (const createdGroupId of groupIds) {
        await send(
          "POST",
          "groups",
          await createGroupRequest({
            actor,
            groupId: createdGroupId,
            name: `Historical group ${createdGroupId}`,
            includeActorAsAdmin: false,
          }),
        );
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
      await send(
        "DELETE",
        `groups/${groupId}`,
        await buildOrganizationGroupDeletionRequest({
          actor,
          groupId,
          organizationId,
        }),
      );
      await db.delete(principalHistoryProgress);
      await db.delete(principalHistoryIndexNodes);
      clearPrincipalPolicySignatureCaches();
      clearStoredPolicySnapshotCache();
      const historyPath = `policy-history?stateHash=${target.stateHash}`;
      const readHistory = async (path: string) =>
        getOrganizationPolicyHistoryOperation.responses[200].parse(
          await send("GET", path),
        );
      const { evidence } = await readHistory(historyPath);
      expect(evidence.organizationPayloads).toHaveLength(33);
      for (const id of groupIds) {
        const source = evidence.groups.find(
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
      const older = await readHistory(`${historyPath}&beforeVersion=34`);
      expect(older).toMatchObject({
        stateHash: target.stateHash,
        beforeVersion: 34,
        nextBeforeVersion: 2,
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
