import {
  verifiedSessionRoots,
  verifiedSessionRootTables,
} from "../../sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../../sqlite/sqliteUpsert";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";

export interface StoredVerifiedSessionRole {
  readonly containerId: string;
  readonly createSignerUserId: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly rootContainerId: string;
  readonly rootCreateSignerUserId: string;
  readonly systemSlot: string | null;
}

export async function saveVerifiedSessionRole(
  execSql: ExecSql,
  role: StoredVerifiedSessionRole,
  options?: { readonly isCurrent?: (() => boolean) | undefined },
): Promise<boolean> {
  if (options?.isCurrent?.() === false) return false;
  await ensureSqlTables(execSql, verifiedSessionRootTables);
  return getClientSQLitePersistenceRuntime(execSql).runMutation(async (db) => {
    if (options?.isCurrent?.() === false) return false;
    await db
      .insert(verifiedSessionRoots)
      .values({
        containerId: role.containerId,
        createSignerUserId: role.createSignerUserId,
        organizationId: role.organizationId,
        parentId: role.parentId,
        rootContainerId: role.rootContainerId,
        rootCreateSignerUserId: role.rootCreateSignerUserId,
        systemSlot: role.systemSlot,
      })
      .onConflictDoUpdate({
        target: [
          verifiedSessionRoots.organizationId,
          verifiedSessionRoots.containerId,
        ],
        set: {
          createSignerUserId: excludedValue(
            verifiedSessionRoots.createSignerUserId,
          ),
          parentId: excludedValue(verifiedSessionRoots.parentId),
          rootContainerId: excludedValue(verifiedSessionRoots.rootContainerId),
          rootCreateSignerUserId: excludedValue(
            verifiedSessionRoots.rootCreateSignerUserId,
          ),
          systemSlot: excludedValue(verifiedSessionRoots.systemSlot),
        },
      })
      .run();
    return true;
  });
}

export async function loadVerifiedSessionRoles(
  execSql: ExecSql,
): Promise<ReadonlyArray<StoredVerifiedSessionRole>> {
  await ensureSqlTables(execSql, verifiedSessionRootTables);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  return db
    .select({
      containerId: verifiedSessionRoots.containerId,
      createSignerUserId: verifiedSessionRoots.createSignerUserId,
      organizationId: verifiedSessionRoots.organizationId,
      parentId: verifiedSessionRoots.parentId,
      rootContainerId: verifiedSessionRoots.rootContainerId,
      rootCreateSignerUserId: verifiedSessionRoots.rootCreateSignerUserId,
      systemSlot: verifiedSessionRoots.systemSlot,
    })
    .from(verifiedSessionRoots);
}
