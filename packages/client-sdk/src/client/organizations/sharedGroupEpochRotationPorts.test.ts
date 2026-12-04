import { expect, test } from "bun:test";
import { createDomainScope } from "../../data/shared/domainScope";
import type { OrganizationDirectoryAndGroups } from "../../workflows/organizations";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import { createSharedOrgRotationPorts } from "./sharedGroupEpochRotationPorts";

test("createSharedOrgRotationPorts gates memberships refresh on personal/paused/admin/session and logs load errors", async () => {
  const logged: unknown[] = [];
  const workflowInput = {
    auth: {
      authToken: "token",
      defaultOrganizationId: "org-personal",
      isAuthenticated: true,
      organizationId: "org-shared",
      userId: "admin-1",
    },
    crypto: { userEncryptionSecretKeys: [new Uint8Array(32)] },
    infra: { dbStatus: "ready", execSql: async () => [] },
    state: { domainScope: createDomainScope(), online: true },
    util: {
      logError: (msg: unknown) => logged.push(msg),
      reportSecurityIncident: async () => undefined,
    },
  } as unknown as InternalWorkflowRuntimeInput;
  let generation = 1;
  const runtime = {
    identityTrustDomain: "https://api.example.test",
    get sessionGeneration() {
      return generation;
    },
    workflowInput: () => workflowInput,
  } as unknown as InternalRuntime;
  const scheduled: string[] = [];
  const staleGate = Promise.withResolvers<void>();
  const ports = createSharedOrgRotationPorts(
    runtime,
    () => ({}) as OrganizationReadModelCoordinator,
    {
      loadLocalDirectory: async ({ organizationId }) => {
        if (organizationId === "org-error") {
          throw new Error("sqlite read error");
        }
        if (organizationId === "org-stale-session") {
          await staleGate.promise;
        }
        return {
          directory: {
            currentUser: {
              isOrgAdmin:
                organizationId === "org-admin" ||
                organizationId === "org-solo-epoch1" ||
                organizationId === "org-stale-session",
            },
            users:
              organizationId === "org-solo-epoch1"
                ? [{ isSelf: true }]
                : [{ isSelf: true }, { isSelf: false }],
          },
        } as unknown as OrganizationDirectoryAndGroups;
      },
      scheduleRotation: async ({ organizationId }) => {
        scheduled.push(organizationId);
      },
    },
  );
  const makeMembership = (
    organizationId: string,
    overrides?: { isPersonalOrganizationOwner?: boolean; syncPaused?: boolean },
  ) =>
    ({
      isPersonalOrganizationOwner:
        overrides?.isPersonalOrganizationOwner ?? false,
      organizationId,
      syncPaused: overrides?.syncPaused ?? false,
    }) as Parameters<typeof ports.onMembershipsRefreshed>[0][number];

  ports.onMembershipsRefreshed([
    makeMembership("org-personal", { isPersonalOrganizationOwner: true }),
    makeMembership("org-paused", { syncPaused: true }),
    makeMembership("org-member"),
    makeMembership("org-solo-epoch1"),
    makeMembership("org-error"),
    makeMembership("org-admin"),
    makeMembership("org-stale-session"),
  ]);
  await ports.onAdminFeedReconciled({
    hasOtherMembers: false,
    organizationId: "org-solo-epoch1",
    readModelCursor: "c-solo",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(scheduled).toEqual(["org-admin"]);
  expect(logged).toHaveLength(1);

  // Advancing sessionGeneration before org-stale-session resolves suppresses scheduling.
  generation = 2;
  staleGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(scheduled).toEqual(["org-admin"]);
});
