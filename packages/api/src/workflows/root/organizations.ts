import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizations,
} from "@tearleads/api-shared/schema";
import type { RootOrganizationSummaryResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { listedAfter, newestFirst } from "../../utils/newestFirst";

const selection = {
  organizationId: organizations.id,
  createdAt: organizations.createdAt,
  billingStatus: organizationBilling.status,
};
function summarize(row: {
  organizationId: string;
  createdAt: Date;
  billingStatus: RootOrganizationSummaryResponse["billingStatus"];
}): RootOrganizationSummaryResponse {
  return { ...row, createdAt: row.createdAt.toISOString() };
}
export async function getRootOrganization(
  executor: DatabaseSession,
  organizationId: string,
) {
  const [row] = await executor
    .select(selection)
    .from(organizations)
    .leftJoin(
      organizationBilling,
      eq(organizationBilling.organizationId, organizations.id),
    )
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return row ? summarize(row) : null;
}
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const order = { at: organizations.createdAt, id: organizations.id };

export async function listRootOrganizations(
  executor: DatabaseSession,
  input: {
    afterId?: string | undefined;
    search?: string | undefined;
    limit: number;
  },
) {
  const search = input.search?.trim().toLowerCase();
  if (search && !UUID_PATTERN.test(search)) {
    return { organizations: [], nextAfterId: null };
  }
  const rows = await executor
    .select(selection)
    .from(organizations)
    .leftJoin(
      organizationBilling,
      eq(organizationBilling.organizationId, organizations.id),
    )
    .where(
      and(
        listedAfter(executor, order, input.afterId),
        search ? eq(organizations.id, search) : undefined,
      ),
    )
    .orderBy(...newestFirst(order))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  return {
    organizations: page.map(summarize),
    nextAfterId:
      rows.length > input.limit ? (page.at(-1)?.organizationId ?? null) : null,
  };
}
