import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { MAX_ROTATION_CONTAINER_REKEYS } from "@tearleads/validators/util";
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
      from ${accessManifestContainerGrantProjection} grant_row
      inner join ${accessManifestHeads} head
        on head.object_kind = 'container'
       and head.object_id = grant_row.container_id
       and head.manifest_hash = grant_row.manifest_hash
      inner join ${containers} c
        on c.id = grant_row.container_id
      where c.organization_id = ${uuidValue(organizationId)}
        and c.depth >= 2
        and c.parent_id is not null
      union
      select c.id as id
      from ${containers} c
      inner join ${accessManifestDocumentLinkProjection} link
        on link.container_id = c.id
      inner join ${accessManifestHeads} head
        on head.object_kind = 'document'
       and head.object_id = link.document_id
       and head.manifest_hash = link.manifest_hash
      where c.organization_id = ${uuidValue(organizationId)}
        and c.depth >= 1
        and exists (
          select 1
          from ${accessManifestDocumentLinkProjection} sibling
          where sibling.manifest_hash = link.manifest_hash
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
 */
export async function assertOrganizationCarriedRekeyCap(
  executor: DatabaseTransaction,
  organizationId: string,
): Promise<void> {
  const count = await countOrganizationCarriedRekeyNodes(
    executor,
    organizationId,
  );
  if (count > MAX_ROTATION_CONTAINER_REKEYS) {
    throw containerCarriedRekeyLimitReached();
  }
}
