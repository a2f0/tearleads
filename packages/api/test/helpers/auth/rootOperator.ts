import { db } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { createRouteApp } from "../../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../../src/services/runtime";
import {
  addUserToAdminGroup,
  prepareUserRemovalFromAdminGroup,
} from "../organizations/organizationAdmin";
import { submitOrganizationGroupPolicyCommit } from "../principals/principalPolicy";
import { registerAndAuthenticateWithOrganization } from "../registerUser";

interface TestOperatorOrganization {
  readonly admin: TestUser;
  readonly organizationId: string;
}

const operatorOrganizationKey = Symbol.for(
  "tearleads.apiTestOperatorOrganization",
);
const membershipQueueKey = Symbol.for("tearleads.apiTestOperatorMembership");

type OperatorTestGlobal = typeof globalThis & {
  [operatorOrganizationKey]?: Promise<TestOperatorOrganization>;
  [membershipQueueKey]?: Promise<unknown>;
};

/**
 * The worker's one operator organization. Test files share a worker's
 * database, and the table admits one designation, so every file grants root
 * through the same organization, administered by a dedicated user. Unlike the
 * API CLI, which refuses personal organizations, this designates the
 * administrator's own, and writes the entitlement the CLI would.
 */
export function testOperatorOrganization(): Promise<TestOperatorOrganization> {
  const store = globalThis as OperatorTestGlobal;
  store[operatorOrganizationKey] ??= (async () => {
    const admin = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(admin);
    await db.insert(operatorOrganization).values({ organizationId });
    await db
      .update(organizationBilling)
      .set({
        currentPeriodEndsAt: null,
        status: "active",
        trialEndsAt: null,
      })
      .where(eq(organizationBilling.organizationId, organizationId));
    return { admin, organizationId };
  })();
  return store[operatorOrganizationKey];
}

/**
 * Runs group commits on the operator organization one at a time: two signed
 * from the same current state would race for its next version.
 */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const store = globalThis as OperatorTestGlobal;
  const next = (store[membershipQueueKey] ?? Promise.resolve()).then(
    work,
    work,
  );
  store[membershipQueueKey] = next.catch(() => undefined);
  return next;
}

/**
 * Grants `user` root as production does: the organization's administrator
 * signs a Members commit adding `user` (unless it is already a member), then
 * an Admins commit making it an administrator.
 */
export async function grantTestRootAccess(user: TestUser): Promise<string> {
  const { admin, organizationId } = await testOperatorOrganization();
  await serialized(() =>
    addUserToAdminGroup({ actor: admin, member: user, organizationId }),
  );
  return organizationId;
}

/**
 * Revokes root with a signed Admins commit that removes `user`, who stays a
 * member of the organization.
 */
export async function revokeTestRootAccess(user: TestUser): Promise<void> {
  const { admin, organizationId } = await testOperatorOrganization();
  await serialized(async () => {
    const removal = await prepareUserRemovalFromAdminGroup({
      actor: admin,
      member: user,
      organizationId,
    });
    const response = await submitOrganizationGroupPolicyCommit({
      actor: admin,
      groupId: removal.adminGroupId,
      groupPolicy: removal.request,
      organizationId,
    });
    if (!response.ok) {
      throw new Error(
        `Failed to remove an operator: ${response.status} ${await response.text()}`,
      );
    }
  });
}

/** Route app whose DB `insert` throws so root audit writes fail before handlers run. */
export function createAuditStoreUnavailableApp(options?: {
  readonly onTransaction?: () => void;
}) {
  const runtime = getDefaultApiServiceRuntime();
  const transaction: typeof runtime.db.transaction = options?.onTransaction
    ? (callback, config) => {
        options.onTransaction?.();
        return runtime.db.transaction(callback, config);
      }
    : runtime.db.transaction.bind(runtime.db);
  return createRouteApp({
    runtime: {
      ...runtime,
      db: {
        delete: runtime.db.delete.bind(runtime.db),
        execute: runtime.db.execute.bind(runtime.db),
        insert: () => {
          throw new Error("audit store unavailable");
        },
        select: runtime.db.select.bind(runtime.db),
        transaction,
        update: runtime.db.update.bind(runtime.db),
      },
    },
  });
}
