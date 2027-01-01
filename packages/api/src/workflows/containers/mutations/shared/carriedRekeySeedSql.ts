import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { type SQL, sql } from "drizzle-orm";
import { uuidValue } from "../../../../utils/postgresSql";

/** `from` the live containers `c` at `minimumDepth` or below with a direct grant. */
export function directlyGrantedContainersSql(
  organizationId: string,
  minimumDepth: number,
): SQL {
  return sql`
    from ${accessManifestHeads} head
    inner join ${accessManifestContainerGrantProjection} grant_row
      on grant_row.manifest_hash = head.manifest_hash
     and grant_row.container_id = head.object_id
    inner join ${containers} c
      on c.id = head.object_id
    where head.organization_id = ${uuidValue(organizationId)}
      and head.object_kind = 'container'
      and c.organization_id = ${uuidValue(organizationId)}
      and c.depth >= ${minimumDepth}`;
}

/**
 * `from` the live containers `c` at `minimumDepth` or below that hold a
 * document currently linked to another container too.
 */
export function multiLinkedContainersSql(
  organizationId: string,
  minimumDepth: number,
): SQL {
  return sql`
    from ${accessManifestHeads} head
    inner join ${accessManifestDocumentLinkProjection} link
      on link.manifest_hash = head.manifest_hash
     and link.document_id = head.object_id
    inner join ${containers} c
      on c.id = link.container_id
    where head.organization_id = ${uuidValue(organizationId)}
      and head.object_kind = 'document'
      and c.organization_id = ${uuidValue(organizationId)}
      and c.depth >= ${minimumDepth}
      and exists (
        select 1
        from ${accessManifestDocumentLinkProjection} sibling
        where sibling.manifest_hash = head.manifest_hash
          and sibling.document_id = head.object_id
          and sibling.container_id <> link.container_id
      )`;
}
