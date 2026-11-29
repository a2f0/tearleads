import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  accessManifests,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { uniqueSortedStrings } from "../../../utils/array";
import {
  jsonTextProperty,
  uuidColumnEqualsJsonText,
  visitedPathAppend,
  visitedPathContains,
  visitedPathStart,
} from "../../../utils/postgresSql";
import {
  ContainerKekTargetError,
  type ContainerKekTargetStatus,
  siblingContainerKekError,
} from "./containerKekTargetError";
import {
  type ContainerManifestTarget,
  readContainerManifestTarget,
  sqlSafeInteger,
} from "./containerManifestTargetState";

const containerAncestorClosureRowSchema = z.object({
  cycleDetected: z.boolean(),
  depth: sqlSafeInteger,
  id: z.string(),
  manifestHash: z.string(),
  objectId: z.string(),
  objectKind: z.string(),
  state: z.unknown().optional(),
});

function expandStrictIdsFromRows(
  strictContainerIds: ReadonlySet<string>,
  rows: readonly z.output<typeof containerAncestorClosureRowSchema>[],
): Set<string> {
  const parentById = new Map<string, string | null>();
  for (const row of rows) {
    if (parentById.has(row.id)) continue;
    try {
      const target = readContainerManifestTarget({
        containerId: row.id,
        state: row.state,
      });
      parentById.set(row.id, target.parentContainerId);
    } catch {
      parentById.set(row.id, null);
    }
  }
  const closure = new Set<string>();
  for (const seedId of strictContainerIds) {
    let current: string | null = seedId;
    while (current !== null && !closure.has(current)) {
      closure.add(current);
      current = parentById.get(current) ?? null;
    }
  }
  return closure;
}

export function expandStrictContainerClosure(
  strictContainerIds: ReadonlySet<string>,
  targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>,
): Set<string> {
  const closure = new Set<string>();
  for (const seedId of strictContainerIds) {
    let current: string | null = seedId;
    while (current !== null && !closure.has(current)) {
      closure.add(current);
      current = targetByContainerId.get(current)?.parentContainerId ?? null;
    }
  }
  return closure;
}

export async function loadCurrentContainerManifestTargetClosure(input: {
  readonly containerIds: readonly string[];
  readonly executor: DatabaseSession;
  readonly strictContainerIds?: ReadonlySet<string> | undefined;
}): Promise<Map<string, ContainerManifestTarget>> {
  const seedContainerIds = uniqueSortedStrings(input.containerIds);
  // Validate the full ancestor chain from the signed current manifest heads.
  // Structural container rows cannot replace the signed KEK parent edge. The
  // recursive CTE keeps deep hierarchies to one round trip and fails closed on
  // missing, stale, malformed, or cyclic parent heads.
  const result = await input.executor.execute(sql`
    with recursive ancestor_path as (
      select
        h.object_id,
        h.manifest_hash,
        m.object_kind,
        m.object_id as manifest_object_id,
        m.state,
        ${visitedPathStart(sql`h.object_id`)} as visited_path,
        false as cycle_detected,
        0 as depth
      from ${accessManifestHeads} h
      inner join ${accessManifests} m on m.manifest_hash = h.manifest_hash
      where h.object_kind = 'container'
        and h.object_id in (${sql.join(
          seedContainerIds.map((containerId) => sql`${containerId}`),
          sql`, `,
        )})
      union all
      select
        h.object_id,
        h.manifest_hash,
        m.object_kind,
        m.object_id as manifest_object_id,
        m.state,
        ${visitedPathAppend(sql`ap.visited_path`, sql`h.object_id`)},
        ${visitedPathContains(
          sql`ap.visited_path`,
          sql`h.object_id`,
        )} as cycle_detected,
        ap.depth + 1
      from ancestor_path ap
      cross join ${accessManifestHeads} h
      inner join ${accessManifests} m on m.manifest_hash = h.manifest_hash
      where h.object_kind = 'container'
        and ${uuidColumnEqualsJsonText(
          sql`h.object_id`,
          jsonTextProperty(sql`ap.state`, "parentContainerId"),
        )}
        and not ap.cycle_detected
        and ap.depth < ${MAX_CONTAINER_PATH_LENGTH - 1}
        and ${jsonTextProperty(sql`ap.state`, "parentContainerId")} is not null
    )
    select
      object_id as "id",
      manifest_hash as "manifestHash",
      object_kind as "objectKind",
      manifest_object_id as "objectId",
      state as "state",
      depth as "depth",
      cycle_detected as "cycleDetected"
    from ancestor_path
  `);
  const parsedRows = result.rows
    .map((value) => {
      const parsed = containerAncestorClosureRowSchema.safeParse(value);
      if (!parsed.success) {
        throw new ContainerKekTargetError(
          "Unexpected row shape from container ancestor KEK closure",
          409,
        );
      }
      return parsed.data;
    })
    // Sort in JS instead of SQL so PostgreSQL avoids an explicit Sort node on
    // the recursive CTE while keeping validation errors deterministic (#3396).
    .sort((left, right) => compareCanonicalStrings(left.id, right.id));
  return collectClosureTargetsFromRows(parsedRows, input.strictContainerIds);
}

function toValidatedClosureTarget(
  row: z.output<typeof containerAncestorClosureRowSchema>,
  strictClosure: ReadonlySet<string> | null,
): ContainerManifestTarget {
  if (row.cycleDetected) {
    const isSibling = strictClosure !== null && !strictClosure.has(row.id);
    throw isSibling
      ? siblingContainerKekError("Container parent cycle detected")
      : new ContainerKekTargetError(
          `Container parent cycle detected at container ${row.id}`,
          409,
          false,
        );
  }
  if (row.objectKind !== "container" || row.objectId !== row.id) {
    throw new ContainerKekTargetError(
      "Container manifest bundle mismatch",
      409,
    );
  }
  const target = readContainerManifestTarget({
    containerId: row.id,
    state: row.state,
  });
  if (
    row.depth >= MAX_CONTAINER_PATH_LENGTH - 1 &&
    target.parentContainerId !== null
  ) {
    throw new ContainerKekTargetError(
      "Container path exceeds maximum depth",
      409,
    );
  }
  return {
    containerId: row.id,
    containerManifestHash: row.manifestHash,
    containerKeyEpochId: target.containerKeyEpochId,
    parentContainerId: target.parentContainerId,
  };
}

function collectClosureTargetsFromRows(
  parsedRows: readonly z.output<typeof containerAncestorClosureRowSchema>[],
  strictContainerIds?: ReadonlySet<string> | undefined,
): Map<string, ContainerManifestTarget> {
  const strictClosure = strictContainerIds
    ? expandStrictIdsFromRows(strictContainerIds, parsedRows)
    : null;
  const targetByContainerId = new Map<string, ContainerManifestTarget>();
  for (const row of parsedRows) {
    const validated = toValidatedClosureTarget(row, strictClosure);
    if (!targetByContainerId.has(row.id)) {
      targetByContainerId.set(row.id, validated);
    }
  }
  return targetByContainerId;
}

function assertContainerAncestorClosureIsComplete(
  targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>,
  strictContainerIds?: ReadonlySet<string> | undefined,
): void {
  const strictClosure = strictContainerIds
    ? expandStrictContainerClosure(strictContainerIds, targetByContainerId)
    : null;
  for (const target of targetByContainerId.values()) {
    if (
      target.parentContainerId !== null &&
      !targetByContainerId.has(target.parentContainerId)
    ) {
      const isSibling =
        strictClosure !== null && !strictClosure.has(target.containerId);
      throw isSibling
        ? siblingContainerKekError("Container KEK parent target is missing")
        : new ContainerKekTargetError(
            `Container KEK parent target is missing for container ${target.containerId} (parent: ${target.parentContainerId})`,
            409,
            false,
          );
    }
  }
}

export async function listCurrentContainerKekTargetClosureIdsMapped<
  E extends Error,
>(
  containerIds: readonly string[],
  executor: DatabaseSession,
  mapError: (message: string, status: ContainerKekTargetStatus) => E,
  strictContainerIds?: ReadonlySet<string> | undefined,
): Promise<string[]> {
  try {
    const uniqueContainerIds = uniqueSortedStrings(containerIds);
    if (uniqueContainerIds.length === 0) {
      return [];
    }
    const targetByContainerId: Map<string, ContainerManifestTarget> =
      await loadCurrentContainerManifestTargetClosure({
        containerIds: uniqueContainerIds,
        executor,
        strictContainerIds,
      });
    if (
      uniqueContainerIds.some(
        (containerId) => !targetByContainerId.has(containerId),
      )
    ) {
      throw new ContainerKekTargetError("Container manifest head missing", 409);
    }
    assertContainerAncestorClosureIsComplete(
      targetByContainerId,
      strictContainerIds,
    );
    return uniqueSortedStrings([...targetByContainerId.keys()]);
  } catch (error) {
    if (error instanceof ContainerKekTargetError) {
      throw mapError(error.message, error.status);
    }
    throw error;
  }
}
