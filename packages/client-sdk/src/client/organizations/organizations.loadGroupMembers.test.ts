import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  organizationReadModelOrganizationId,
  organizationReadModelSnapshot,
  organizationReadModelUserId,
} from "../../../test/helpers/data/organizationReadModelProjectionFixtures";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import { createOrganizations } from ".";

const GROUP_ID = `group-${organizationReadModelOrganizationId}`;

test("loadGroupMembers returns null without an authenticated organization or groupId", async () => {
  const { close, execSql } = await createTestExecSql(
    "organizations-load-group-members-unauthenticated",
  );
  let readModelRequests = 0;
  let auth: Partial<InternalWorkflowRuntimeInput["auth"]> = {
    isAuthenticated: false,
    organizationId: organizationReadModelOrganizationId,
    userId: organizationReadModelUserId,
  };
  const organizations = createOrganizations(
    createInternalRuntimeFixture(() =>
      createWorkflowInputFixture({
        apiClient: createMockApiClient({
          async getOrganizationReadModelResult() {
            readModelRequests += 1;
            return { data: organizationReadModelSnapshot(), ok: true };
          },
        }),
        auth,
        execSql,
      }),
    ),
    () => {
      throw new Error("No organization is resumed in this test");
    },
  );

  try {
    await expect(organizations.loadGroupMembers(GROUP_ID)).resolves.toBeNull();

    auth = {
      isAuthenticated: true,
      organizationId: null,
      userId: organizationReadModelUserId,
    };
    await expect(organizations.loadGroupMembers(GROUP_ID)).resolves.toBeNull();

    auth = {
      isAuthenticated: true,
      organizationId: organizationReadModelOrganizationId,
      userId: organizationReadModelUserId,
    };
    await expect(organizations.loadGroupMembers("")).resolves.toBeNull();

    expect(readModelRequests).toBe(0);
  } finally {
    close();
  }
});

test("loadGroupMembers reconciles by default, supports reconcile: false, and fails closed when feed fails", async () => {
  const { close, execSql } = await createTestExecSql(
    "organizations-load-group-members-reconcile-options",
  );
  const requestedOrganizations: string[] = [];
  let failFeed = false;
  const workflowInput = createWorkflowInputFixture({
    apiClient: createMockApiClient({
      async getOrganizationReadModelResult(organizationId) {
        requestedOrganizations.push(organizationId);
        if (failFeed) {
          return {
            kind: "http",
            message: "Service unavailable",
            method: "GET",
            ok: false,
            path: `/organizations/${organizationId}/read-model`,
            report: () => {},
            status: 503,
            statusText: "Service Unavailable",
          };
        }
        return { data: organizationReadModelSnapshot(), ok: true };
      },
    }),
    auth: {
      isAuthenticated: true,
      organizationId: organizationReadModelOrganizationId,
      userId: organizationReadModelUserId,
    },
    execSql,
  });
  const organizations = createOrganizations(
    createInternalRuntimeFixture(() => workflowInput),
    () => {
      throw new Error("No organization is resumed in this test");
    },
  );

  try {
    // Default reconciles and returns current projected group members.
    const fetched = await organizations.loadGroupMembers(GROUP_ID);
    expect(fetched).toEqual({
      groupId: GROUP_ID,
      members: [{ role: "admin", userId: organizationReadModelUserId }],
      organizationId: organizationReadModelOrganizationId,
    });
    expect(requestedOrganizations).toHaveLength(1);

    // Explicit `reconcile: false` reads locally with 0 network calls.
    const cached = await organizations.loadGroupMembers(GROUP_ID, {
      reconcile: false,
    });
    expect(cached).toEqual(fetched);
    expect(requestedOrganizations).toHaveLength(1);

    // Default call reconciles again so remote updates are never missed.
    const refreshed = await organizations.loadGroupMembers(GROUP_ID);
    expect(refreshed).toEqual(fetched);
    expect(requestedOrganizations).toHaveLength(2);

    // When a fresh reconcile fails, never silently return stale local members.
    failFeed = true;
    await expect(organizations.loadGroupMembers(GROUP_ID)).resolves.toBeNull();
    expect(requestedOrganizations).toHaveLength(3);
  } finally {
    close();
  }
});

test("loadGroupMembers reports security incidents and returns null when reconcile rejects", async () => {
  const { close, execSql } = await createTestExecSql(
    "organizations-load-group-members-reconcile-error",
  );
  const incidents: Array<{
    readonly error: unknown;
    readonly context: unknown;
  }> = [];
  const baseWorkflowInput = createWorkflowInputFixture({
    apiClient: createMockApiClient({
      async getOrganizationReadModelResult() {
        throw new KeyingVerificationError(
          "signature_mismatch",
          "Tampered organization read model",
        );
      },
    }),
    auth: {
      isAuthenticated: true,
      organizationId: organizationReadModelOrganizationId,
      userId: organizationReadModelUserId,
    },
    execSql,
  });
  const workflowInput: InternalWorkflowRuntimeInput = {
    ...baseWorkflowInput,
    util: {
      ...baseWorkflowInput.util,
      reportSecurityIncident: async (error, context) => {
        incidents.push({ context, error });
      },
    },
  };
  const organizations = createOrganizations(
    createInternalRuntimeFixture(() => workflowInput),
    () => {
      throw new Error("No organization is resumed in this test");
    },
  );

  try {
    await expect(organizations.loadGroupMembers(GROUP_ID)).resolves.toBeNull();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.error).toBeInstanceOf(KeyingVerificationError);
    expect(incidents[0]?.context).toMatchObject({
      objectId: organizationReadModelOrganizationId,
      objectKind: "principal",
      operation: "organization.read_model.reconcile",
      organizationId: organizationReadModelOrganizationId,
    });
  } finally {
    close();
  }
});
