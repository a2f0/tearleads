import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { MAX_STAGED_CARRIED_REKEYS } from "@tearleads/validators/util";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { uuidValue } from "../../../../utils/postgresSql";
import {
  ContainerMutationError,
  containerCarriedRekeyLimitReached,
} from "../errors";

const carryNodeCountRowSchema = z.object({
  count: z.unknown(),
});

/**
 * Counts every non-root (`depth >= 1`) structural carry node in `organizationId`:
 * every live container at `depth >= 1` that is either:
 *   (a) a proper ancestor of a directly granted container, or
 *   (b) a container holding a multi-linked document (`>= 2` currently linked
 *       containers) or a proper ancestor of one.
 *
 * This org-wide set is a superset of the carried-rekey closure that any
 * single-container rotation or multi-container group policy rotation in the
 * organization can ever owe.
 */
export async function countOrganizationCarriedRekeyNodes(
  executor: DatabaseTransaction,
  organizationId: string,
): Promise<number> {
  const result = await executor.execute(sql`
    with recursive seeds as (
      select c.parent_id as id
      from ${accessManifestHeads} head
      inner join ${accessManifestContainerGrantProjection} grant_row
        on grant_row.manifest_hash = head.manifest_hash
       and grant_row.container_id = head.object_id
      inner join ${containers} c
        on c.id = head.object_id
      where head.organization_id = ${uuidValue(organizationId)}
        and head.object_kind = 'container'
        and c.organization_id = ${uuidValue(organizationId)}
        and c.depth >= 2
        and c.parent_id is not null
      union
      select c.id as id
      from ${accessManifestHeads} head
      inner join ${accessManifestDocumentLinkProjection} link
        on link.manifest_hash = head.manifest_hash
       and link.document_id = head.object_id
      inner join ${containers} c
        on c.id = link.container_id
      where head.organization_id = ${uuidValue(organizationId)}
        and head.object_kind = 'document'
        and c.organization_id = ${uuidValue(organizationId)}
        and c.depth >= 1
        and exists (
          select 1
          from ${accessManifestDocumentLinkProjection} sibling
          where sibling.manifest_hash = head.manifest_hash
            and sibling.document_id = head.object_id
            and sibling.container_id <> link.container_id
        )
    ),
    carry_nodes as (
      select c.id, c.parent_id, c.depth
      from ${containers} c
      inner join seeds on seeds.id = c.id
      where c.organization_id = ${uuidValue(organizationId)}
        and c.depth >= 1
      union
      select parent.id, parent.parent_id, parent.depth
      from ${containers} parent
      inner join carry_nodes on parent.id = carry_nodes.parent_id
      where parent.organization_id = ${uuidValue(organizationId)}
        and parent.depth >= 1
    )
    select count(*) as count from carry_nodes
  `);
  const parsed = carryNodeCountRowSchema.safeParse(result.rows[0]);
  const count = parsed.success ? Number(parsed.data.count) : Number.NaN;
  if (!parsed.success || !Number.isSafeInteger(count) || count < 0) {
    throw new ContainerMutationError(
      "Organization carried rekey node count is unavailable",
      409,
    );
  }
  return count;
}

/**
 * Called under the organization lock after persisting structural/grant/link
 * changes for `share`, `create` with direct grants, `move`, or multi-container
 * document `link` — never for `revoke`, `rekey`, `unlink`, or `purge`.
 * Enforces the staged organization carry ceiling (`MAX_STAGED_CARRIED_REKEYS`,
 * 1,024) so every reachable tree can be carried atomically inline (<= 256) or
 * via carried-rekey stage promotion (<= 1,024).
 */
export async function assertOrganizationCarriedRekeyCap(
  executor: DatabaseTransaction,
  organizationId: string,
): Promise<void> {
  const count = await countOrganizationCarriedRekeyNodes(
    executor,
    organizationId,
  );
  if (count > MAX_STAGED_CARRIED_REKEYS) {
    throw containerCarriedRekeyLimitReached();
  }
}

/**
 * Runs a multi-container batch whose mutations defer the carried-rekey cap
 * check, then enforces the cap once on the post-batch state if any mutation
 * could have grown the org's carry set. The wrapper owns the final assert so
 * a batch caller cannot defer the check and forget to enforce it.
 */
export async function withDeferredCarriedRekeyCapCheck<T>(
  executor: DatabaseTransaction,
  organizationId: string,
  run: (deferCarriedRekeyCapCheck: () => void) => Promise<T>,
): Promise<T> {
  let capCheckNeeded = false;
  const result = await run(() => {
    capCheckNeeded = true;
  });
  if (capCheckNeeded) {
    await assertOrganizationCarriedRekeyCap(executor, organizationId);
  }
  return result;
}
