import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalHistoryIndexNodes,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { getPrincipalPolicyOperation } from "@tearleads/validators/operation";
import { PrincipalPolicyBundleResponseSchema } from "@tearleads/validators/response";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { seedLongPrincipalHistory } from "../../../test/helpers/principals/longPrincipalHistory";
import { clearStoredPolicySnapshotCache } from "../../../test/helpers/principals/principalSnapshotVerificationCache";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { clearProjectionDirectoryBindingsCache } from "../../workflows/principals/projection/projectionDirectoryBindings";

test("GET policy prepares outside the transaction and eventually succeeds", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const policy = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "organization", organizationId)).json(),
  );
  await seedLongPrincipalHistory({
    actor: owner,
    policy,
    throughVersion: 65,
  });
  await db.delete(principalHistoryProgress);
  await db.delete(principalHistoryIndexNodes);
  clearPrincipalPolicySignatureCaches();
  clearStoredPolicySnapshotCache();
  clearProjectionDirectoryBindingsCache();
  const progress = new Set<string>();
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const response = await routeApp.request(
      `/principals/organization/${organizationId}/policy`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
      },
    );
    if (response.status === 202) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const pending = getPrincipalPolicyOperation.responses[202].parse(
        await response.json(),
      );
      expect(pending.committed).toBe(false);
      expect(progress.has(pending.progressToken)).toBe(false);
      progress.add(pending.progressToken);
      expect(
        (await getCurrentPrincipalState("organization", organizationId, db))
          ?.version,
      ).toBe(65);
      continue;
    }
    expect(response.status, await response.clone().text()).toBe(200);
    const result = getPrincipalPolicyOperation.responses[200].parse(
      await response.json(),
    );
    if ("unchanged" in result) throw new Error("Expected a policy page");
    expect(result.currentState.version).toBe(65);
    expect(progress.size).toBeGreaterThan(0);
    return;
  }
  throw new Error("Policy preparation failed to converge");
}, 30_000);
