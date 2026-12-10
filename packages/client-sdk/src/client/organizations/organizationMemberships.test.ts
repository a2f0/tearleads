import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type { OrganizationMembershipsResponse } from "@tearleads/validators/response";
import { createDomainScope } from "../../data/shared/domainScope";
import type { OrganizationMembership } from "../../workflows/organizations";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import { createOrganizationMemberships } from "./organizationMemberships";

const LIST: OrganizationMembershipsResponse = {
  memberships: [
    {
      isPersonalOrganizationOwner: false,
      leaveRequestedAt: null,
      organizationId: "org-a",
      syncPaused: false,
    },
  ],
  revision: "revision-1",
};

test("a refresh under the held revision sends no request and still reaches every consumer of a refresh", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-memberships-conduit",
  );
  try {
    let reads = 0;
    let domainScope = createDomainScope();
    const runtime = {
      workflowInput: () =>
        ({
          apiClient: {
            async listOrganizationMemberships() {
              reads += 1;
              return LIST;
            },
          },
          auth: { isAuthenticated: true },
          infra: { dbStatus: "ready", execSql },
          state: { domainScope, online: true },
        }) as unknown as InternalWorkflowRuntimeInput,
    } as unknown as InternalRuntime;
    const refreshed: Array<readonly OrganizationMembership[]> = [];
    const heard: Array<readonly OrganizationMembership[]> = [];
    const memberships = createOrganizationMemberships(
      runtime,
      () => ({
        async reconcileNow() {},
        resetDiscovered() {},
      }),
      // Schedules the shared-group rotation scans a connect owes.
      (list) => refreshed.push(list),
    );
    memberships.subscribeToMemberships((list) => heard.push(list));

    expect(memberships.appliedRevision()).toBeUndefined();
    expect(await memberships.refresh()).toEqual(LIST.memberships);
    expect(memberships.appliedRevision()).toBe("revision-1");
    expect(reads).toBe(1);

    expect(
      await memberships.refresh({ currentRevision: "revision-1" }),
    ).toEqual(LIST.memberships);
    expect(reads).toBe(1);
    expect(refreshed).toEqual([LIST.memberships, LIST.memberships]);
    expect(heard).toEqual([LIST.memberships, LIST.memberships]);

    expect(
      await memberships.refresh({ currentRevision: "revision-2" }),
    ).toEqual(LIST.memberships);
    expect(reads).toBe(2);

    // The held list belongs to the scope that applied it.
    domainScope = createDomainScope();
    expect(memberships.appliedRevision()).toBeUndefined();
  } finally {
    close();
  }
});
