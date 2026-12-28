import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containers,
} from "@tearleads/api-shared/schema";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getCurrentContainerKeyEpochPins } from "../../../../access/read/containerKekStore";
import { uuidValue } from "../../../../utils/postgresSql";
import { ContainerMutationError, descendantRekeysRequired } from "../errors";
import { assertDescendantRekeysWritable } from "./descendantRekeyAccess";

const ancestryRowSchema = z.object({
  id: z.string(),
  parent_id: z.string().nullable(),
  depth: z.unknown(),
});

const closureSeedRowSchema = z.object({
  id: z.string(),
  include_self: z.boolean(),
});

const ANCESTRY_CHUNK_SIZE = 500;

interface PathNode {
  readonly depth: number;
  readonly id: string;
  readonly parentId: string | null;
}

/**
 * Whether a rotation that leaves `strandedIds` stale must be refused, and what
 * it must then carry. `closureIds` is every level it owes, parent-first.
 *
 * Every reachable tree fits inside `MAX_STAGED_CARRIED_REKEYS` because
 * share, link, and move enforce the org-wide structural carry-node cap before
 * committing, so there is no lazy-remainder waiver: if any level in
 * `closureIds` is stranded, the entire closure is owed. Assumes greenfield
 * organizations obeying the structural cap invariant.
 */
export function requiredCarriedRekeys(input: {
  readonly closureIds: readonly string[];
  readonly strandedIds: ReadonlySet<string>;
}): readonly string[] | null {
  return input.closureIds.some((containerId) =>
    input.strandedIds.has(containerId),
  )
    ? input.closureIds
    : null;
}

/**
 * The levels one carried chain owes: everything below the topmost rotated
 * container on it, rotated containers included. One rotated before its own
 * parent, in the same batch, is left pinned to a retired epoch like any other
 * level, so being rotated excuses nothing.
 *
 * For a directly granted container `G`, `chain` runs from `G`'s parent upward.
 * For a container `B` holding a multi-linked document (`>= 2` linked
 * containers), `chain` runs from `B` itself upward. A chain the bounded walk
 * could not follow to a rotated container owes nothing: create and move
 * enforce the readable depth, so this remains a fail-safe for malformed stored
 * trees. A revocation must never be blockable by a tree's shape.
 */
export function owedLevelsOnChain<T extends { readonly id: string }>(
  chain: readonly T[],
  rotatedIds: ReadonlySet<string>,
): readonly T[] {
  const topmostRotated = chain.findLastIndex((level) =>
    rotatedIds.has(level.id),
  );
  return chain.slice(0, Math.max(topmostRotated, 0));
}

async function loadRotatedNodes(
  executor: DatabaseTransaction,
  rotatedContainerIds: readonly string[],
): Promise<PathNode[]> {
  return executor
    .select({
      depth: containers.depth,
      id: containers.id,
      parentId: containers.parentId,
    })
    .from(containers)
    .where(inArray(containers.id, [...rotatedContainerIds]));
}

/**
 * Live containers in `organizationId` that seed the carried-rekey closure:
 * - Directly granted containers at `depth >= shallowest + 2` (`includeSelf: false`:
 *   only proper ancestors strictly below the rotation are owed; the grantee
 *   repairs its own container).
 * - Containers at `depth >= shallowest + 1` linked to a multi-linked document
 *   (`>= 2` currently linked containers; `includeSelf: true`: the container
 *   itself and its proper ancestors strictly below the rotation are owed).
 */
async function loadClosureSeeds(
  executor: DatabaseTransaction,
  organizationId: string,
  shallowest: number,
): Promise<Array<{ readonly id: string; readonly includeSelf: boolean }>> {
  const result = await executor.execute(sql`
    select c.id as id, false as include_self
    from ${accessManifestHeads} head
    inner join ${accessManifestContainerGrantProjection} grant_row
      on grant_row.manifest_hash = head.manifest_hash
     and grant_row.container_id = head.object_id
    inner join ${containers} c
      on c.id = head.object_id
    where head.organization_id = ${uuidValue(organizationId)}
      and head.object_kind = 'container'
      and c.organization_id = ${uuidValue(organizationId)}
      and c.depth >= ${shallowest + 2}
    union
    select c.id as id, true as include_self
    from ${accessManifestHeads} head
    inner join ${accessManifestDocumentLinkProjection} link
      on link.manifest_hash = head.manifest_hash
     and link.document_id = head.object_id
    inner join ${containers} c
      on c.id = link.container_id
    where head.organization_id = ${uuidValue(organizationId)}
      and head.object_kind = 'document'
      and c.organization_id = ${uuidValue(organizationId)}
      and c.depth >= ${shallowest + 1}
      and exists (
        select 1
        from ${accessManifestDocumentLinkProjection} sibling
        where sibling.manifest_hash = head.manifest_hash
          and sibling.document_id = head.object_id
          and sibling.container_id <> link.container_id
      )
  `);
  const seeds: Array<{ readonly id: string; readonly includeSelf: boolean }> =
    [];
  for (const value of result.rows) {
    const row = closureSeedRowSchema.safeParse(value);
    if (!row.success) {
      throw new ContainerMutationError(
        "Container carried-rekey seed row is malformed",
        409,
      );
    }
    seeds.push({ id: row.data.id, includeSelf: row.data.include_self });
  }
  return seeds;
}

/** Each container's ancestry, walked upward no further than `stopDepth`. */
async function loadAncestry(
  executor: DatabaseTransaction,
  containerIds: readonly string[],
  stopDepth: number,
): Promise<Map<string, PathNode>> {
  const nodes = new Map<string, PathNode>();
  for (
    let start = 0;
    start < containerIds.length;
    start += ANCESTRY_CHUNK_SIZE
  ) {
    const chunk = containerIds.slice(start, start + ANCESTRY_CHUNK_SIZE);
    const result = await executor.execute(sql`
      with recursive ancestry as (
        select ${containers.id} as id, ${containers.parentId} as parent_id,
               ${containers.depth} as depth, 0 as distance
        from ${containers}
        where ${containers.id} in (${sql.join(
          chunk.map((containerId) => uuidValue(containerId)),
          sql`, `,
        )})
        union all
        select parent.id, parent.parent_id, parent.depth, ancestry.distance + 1
        from ${containers} parent
        inner join ancestry on parent.id = ancestry.parent_id
        where ancestry.depth > ${stopDepth}
          and ancestry.distance < ${MAX_CONTAINER_PATH_LENGTH}
      )
      select distinct id, parent_id, depth from ancestry
    `);
    for (const value of result.rows) {
      const row = ancestryRowSchema.safeParse(value);
      // The driver may hand `depth` back as a string or bigint.
      const depth = row.success ? Number(row.data.depth) : Number.NaN;
      if (!row.success || !Number.isInteger(depth)) {
        throw new ContainerMutationError(
          "Container ancestry row is malformed",
          409,
        );
      }
      nodes.set(row.data.id, {
        depth,
        id: row.data.id,
        parentId: row.data.parent_id,
      });
    }
  }
  return nodes;
}

/**
 * Strict descendants of the topmost rotated container on each carried chain,
 * parent-first, including any rotated further down:
 * - Every proper ancestor of a directly granted container (a writer granted
 *   only further down can never re-key an ancestor itself, since rekeys are
 *   authorized over the root-to-target path).
 * - Every container holding a multi-linked document (`>= 2` linked containers)
 *   and its proper ancestors (a writer accessing the document through another
 *   link may lack write access on this sibling container and cannot re-key it).
 *
 * Scans only current `access_manifest_heads` for the organization (never
 * historical link or grant rows) to find directly granted and multi-linked
 * seeds, then walks upward only from those seeds rather than down the whole
 * rotated subtree.
 */
async function listGrantedPathDescendants(
  executor: DatabaseTransaction,
  organizationId: string,
  rotated: readonly PathNode[],
): Promise<PathNode[]> {
  const rotatedIds = new Set(rotated.map((node) => node.id));
  const shallowest = Math.min(...rotated.map((node) => node.depth));
  const seeds = await loadClosureSeeds(executor, organizationId, shallowest);
  if (seeds.length === 0) return [];
  const seedIds = [...new Set(seeds.map((seed) => seed.id))];
  const nodes = await loadAncestry(executor, seedIds, shallowest);
  const closure = new Map<string, PathNode>();
  for (const seed of seeds) {
    // Nearest-first chain up to the shallowest rotation: from the container
    // itself for multi-linked containers, or from its parent for direct grants.
    const chain: PathNode[] = [];
    let node = seed.includeSelf
      ? nodes.get(seed.id)
      : nodes.get(nodes.get(seed.id)?.parentId ?? "");
    while (node && node.depth >= shallowest) {
      chain.push(node);
      node = node.parentId === null ? undefined : nodes.get(node.parentId);
    }
    for (const level of owedLevelsOnChain(chain, rotatedIds)) {
      closure.set(level.id, level);
    }
  }
  return [...closure.values()].sort(
    (left, right) => left.depth - right.depth || (left.id < right.id ? -1 : 1),
  );
}

/**
 * No-brick for writes (#2340, #3588): a committed rotation never leaves a
 * level above a directly granted container, or a container holding a
 * multi-linked document (or its ancestors), pinned to a retired parent epoch.
 * A self-revoker may lose the authority to carry these rekeys; it must ask a
 * member who retains write access.
 *
 * Call after the rotation and everything it carried are persisted, in the same
 * transaction. The refusal names the whole owed set, not just what is stale
 * now: each rekey the client carries stales the level beneath it, so anything
 * less costs a refusal per level, and the refused attempt rolled back anyway.
 */
async function assertGrantedPathsCurrentBelow(input: {
  readonly executor: DatabaseTransaction;
  readonly revokerUserId?: string | undefined;
  readonly organizationId: string;
  readonly rotatedContainerIds: readonly string[];
}): Promise<void> {
  if (input.rotatedContainerIds.length === 0) return;
  const rotated = await loadRotatedNodes(
    input.executor,
    input.rotatedContainerIds,
  );
  if (rotated.length === 0) return;
  const closure = await listGrantedPathDescendants(
    input.executor,
    input.organizationId,
    rotated,
  );
  if (closure.length === 0) return;
  const pins = await getCurrentContainerKeyEpochPins(
    [
      ...closure.map((node) => node.id),
      ...closure.flatMap((node) => (node.parentId ? [node.parentId] : [])),
    ],
    input.executor,
  );
  const strandedIds = new Set<string>();
  for (const node of closure) {
    const pin = pins.get(node.id);
    // An unkeyed container wraps nothing to its parent.
    if (!pin || node.parentId === null) continue;
    if (
      pin.parentContainerKeyEpochId !== (pins.get(node.parentId)?.id ?? null)
    ) {
      strandedIds.add(node.id);
    }
  }
  // Every reachable tree fits inside MAX_STAGED_CARRIED_REKEYS (enforced
  // structurally at share, link, and move; carried inline up to
  // MAX_ROTATION_CONTAINER_REKEYS or via carried-rekey stage promotion up to
  // MAX_STAGED_CARRIED_REKEYS), so the entire owed closure is required with no
  // lazy-remainder waiver. A refused inline write is repaired by the SDK as
  // standalone rotations.
  const required = requiredCarriedRekeys({
    closureIds: closure.map((node) => node.id),
    strandedIds,
  });
  if (required) {
    if (input.revokerUserId) {
      await assertDescendantRekeysWritable({
        executor: input.executor,
        requiredContainerIds: required,
        userId: input.revokerUserId,
      });
    }
    throw descendantRekeysRequired(required);
  }
}

/**
 * Hold every organization a batch rotated in to the rule, each on its own. A
 * carried rekey must sit below the rotation it rides, so today a batch stays
 * in one organization; this walks whichever it names regardless, as defence in
 * depth, since a batch locks all of them and a member of two must never strand
 * a grantee in the other.
 */
export async function assertGrantedPathsCurrentBelowRotations(input: {
  readonly executor: DatabaseTransaction;
  readonly revokerUserId?: string | undefined;
  readonly rotated: readonly {
    readonly containerId: string;
    readonly organizationId: string;
  }[];
}): Promise<void> {
  const idsByOrganization = new Map<string, string[]>();
  for (const { containerId, organizationId } of input.rotated) {
    const ids = idsByOrganization.get(organizationId) ?? [];
    ids.push(containerId);
    idsByOrganization.set(organizationId, ids);
  }
  // Sorted, so concurrent batches walk organizations in one order.
  for (const organizationId of [...idsByOrganization.keys()].sort()) {
    await assertGrantedPathsCurrentBelow({
      executor: input.executor,
      revokerUserId: input.revokerUserId,
      organizationId,
      rotatedContainerIds: idsByOrganization.get(organizationId) ?? [],
    });
  }
}
