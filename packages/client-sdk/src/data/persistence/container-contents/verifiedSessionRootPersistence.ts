import {
  verifiedSessionRoots,
  verifiedSessionRootTables,
} from "../../sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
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
): Promise<void> {
  await ensureSqlTables(execSql, verifiedSessionRootTables);
  await getClientSQLitePersistenceRuntime(execSql).runMutation(async (db) => {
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
      .onConflictDoNothing()
      .run();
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
