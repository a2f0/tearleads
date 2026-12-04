import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  organizationReadModelGroupsDelta,
  organizationReadModelOrganizationId,
  organizationReadModelSnapshot,
  organizationReadModelUserId,
} from "../../../test/helpers/data/organizationReadModelProjectionFixtures";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import { createOrganizationReadModelCoordinator } from "./organizationReadModels";

test("onAdminFeedReconciled fires on admin feed reconciles, skips non-admins and deltas, and never fails reconcile", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-read-model-auto-rotation-test",
  );
  try {
    const adminSnapshot = organizationReadModelSnapshot();
    let servedResponse = adminSnapshot;
    const apiClient = createMockApiClient({
      async getOrganizationReadModelResult() {
        return { data: servedResponse, ok: true };
      },
    });
    const workflowInput = createWorkflowInputFixture({
      apiClient,
      auth: {
        organizationId: organizationReadModelOrganizationId,
        userId: organizationReadModelUserId,
      },
      execSql,
    });
    const runtime = createInternalRuntimeFixture(() => workflowInput);

    // 1. Admin feed reconcile triggers onAdminFeedReconciled with org & cursor.
    const calls: Array<{
      hasOtherMembers: boolean;
      organizationId: string;
      readModelCursor: string;
    }> = [];
    const coordinator = createOrganizationReadModelCoordinator(runtime, {
      onAdminFeedReconciled: (payload) => {
        calls.push(payload);
      },
    });
    const reconciled = await coordinator.reconcile();
    expect(reconciled).not.toBeNull();
    expect(calls).toEqual([
      {
        hasOtherMembers: true,
        organizationId: organizationReadModelOrganizationId,
        readModelCursor: adminSnapshot.nextCursor,
      },
    ]);

    // 2. Applying a committed delta does NOT re-trigger feed rotation.
    const delta = organizationReadModelGroupsDelta({
      cursor: "cursor-2",
      groupName: "Editors",
    });
    await coordinator.applyCommittedReadModel(
      organizationReadModelOrganizationId,
      delta,
    );
    expect(calls).toHaveLength(1);

    // 3. Non-admin feed reconcile does NOT trigger onAdminFeedReconciled.
    servedResponse = organizationReadModelSnapshot({
      cursor: `${adminSnapshot.nextCursor}-nonadmin`,
      isOrgAdmin: false,
    });
    const nonAdminCalls: unknown[] = [];
    const nonAdminCoordinator = createOrganizationReadModelCoordinator(
      createInternalRuntimeFixture(() => workflowInput),
      {
        onAdminFeedReconciled: (payload) => {
          nonAdminCalls.push(payload);
        },
      },
    );
    await nonAdminCoordinator.reconcile();
    expect(nonAdminCalls).toEqual([]);

    // 4. Synchronous throw or async rejection from onAdminFeedReconciled never
    //    rejects or delays reconcile().
    servedResponse = adminSnapshot;
    const throwingCoordinator = createOrganizationReadModelCoordinator(
      createInternalRuntimeFixture(() => workflowInput),
      {
        onAdminFeedReconciled: () => {
          throw new Error("sync scheduler blowup");
        },
      },
    );
    await expect(throwingCoordinator.reconcile()).resolves.not.toBeNull();

    const rejectingCoordinator = createOrganizationReadModelCoordinator(
      createInternalRuntimeFixture(() => workflowInput),
      {
        onAdminFeedReconciled: async () => {
          throw new Error("async scheduler blowup");
        },
      },
    );
    await expect(rejectingCoordinator.reconcile()).resolves.not.toBeNull();
  } finally {
    close();
  }
});
