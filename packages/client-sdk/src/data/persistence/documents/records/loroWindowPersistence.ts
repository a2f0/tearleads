import { and, eq, inArray } from "drizzle-orm";
import {
  LORO_ISOLATION_FREE,
  type LoroIsolation,
  type LoroWindow,
  loroWindowTakesScopeRow,
} from "../../../documents/shared/sync/loroWindowMachine";
import {
  documentLoroIsolation,
  documentLoroWindows,
} from "../../../sqlite/schema/documentLoroWindowSchema";
import { sqliteRowsPerStatement } from "../../../sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../sqlite/sqlitePersistenceRuntime";
import type { DocumentScope } from "./documentPersistenceTypes";

// One bind names the app kind; the rest carry local ids.
const LOCAL_IDS_PER_STATEMENT = sqliteRowsPerStatement(1, 1);

function windowScope(scope: DocumentScope) {
  return and(
    eq(documentLoroWindows.appKind, scope.appKind),
    eq(documentLoroWindows.localId, scope.localId),
  );
}

function isolationScope(scope: DocumentScope) {
  return and(
    eq(documentLoroIsolation.appKind, scope.appKind),
    eq(documentLoroIsolation.localId, scope.localId),
  );
}

function stringArray(json: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Opens window `windowId` of this lifetime on the scope, replacing the row
 * another of its windows wrote there. A window whose kind takes no such row
 * (`loroWindowTakesScopeRow`) replaces only its own, and writes none while
 * another window's stands.
 */
export async function writeLoroWindowInTransaction(
  tx: Pick<ClientSQLiteTransactionScope, "insert">,
  scope: DocumentScope,
  window: LoroWindow & { readonly windowId: string },
  openedAt: string,
): Promise<void> {
  const values = {
    counts: window.counts ? 1 : 0,
    documentId: window.documentId,
    judge: window.judge,
    kind: window.kind,
    openedAt,
    updateIds: JSON.stringify(window.updateIds),
    windowId: window.windowId,
  };
  await tx
    .insert(documentLoroWindows)
    .values({
      ...values,
      appKind: scope.appKind,
      lifetimeId: window.lifetimeId,
      localId: scope.localId,
    })
    .onConflictDoUpdate({
      set: values,
      ...(loroWindowTakesScopeRow(window.kind)
        ? {}
        : { setWhere: eq(documentLoroWindows.windowId, window.windowId) }),
      target: [
        documentLoroWindows.appKind,
        documentLoroWindows.localId,
        documentLoroWindows.lifetimeId,
      ],
    })
    .run();
}

/**
 * Deletes the row window `windowId` of the lifetime wrote on the scope; a
 * row another of its windows wrote since stays.
 */
export async function deleteOwnLoroWindowInTransaction(
  tx: Pick<ClientSQLiteTransactionScope, "delete">,
  scope: DocumentScope,
  owner: { readonly lifetimeId: string; readonly windowId: string },
): Promise<void> {
  await tx
    .delete(documentLoroWindows)
    .where(
      and(
        windowScope(scope),
        eq(documentLoroWindows.lifetimeId, owner.lifetimeId),
        eq(documentLoroWindows.windowId, owner.windowId),
      ),
    )
    .run();
}

/**
 * This lifetime's open windows count nothing more: after a Loro runtime
 * failure it counted, or once another of its windows opens beside them.
 */
export async function markLoroWindowsNotCountingInTransaction(
  tx: Pick<ClientSQLiteTransactionScope, "update">,
  lifetimeId: string,
): Promise<void> {
  await tx
    .update(documentLoroWindows)
    .set({ counts: 0 })
    .where(eq(documentLoroWindows.lifetimeId, lifetimeId))
    .run();
}

export async function readLoroIsolation(
  db: Pick<ClientSQLiteTransactionScope, "select">,
  scope: DocumentScope,
): Promise<LoroIsolation> {
  const [row] = await db
    .select()
    .from(documentLoroIsolation)
    .where(isolationScope(scope))
    .limit(1)
    .all();
  const suspects = row ? stringArray(row.suspects) : [];
  return row && suspects.length > 0
    ? { status: "isolating", documentId: row.documentId, suspects }
    : LORO_ISOLATION_FREE;
}

/** Drops the windows and isolation of deleted or rebound scopes. */
export async function deleteDocumentLoroWindowsInTransaction(
  tx: Pick<ClientSQLiteTransactionScope, "delete">,
  appKind: string,
  localIds: readonly string[],
): Promise<void> {
  for (
    let offset = 0;
    offset < localIds.length;
    offset += LOCAL_IDS_PER_STATEMENT
  ) {
    const batch = localIds.slice(offset, offset + LOCAL_IDS_PER_STATEMENT);
    await tx
      .delete(documentLoroWindows)
      .where(
        and(
          eq(documentLoroWindows.appKind, appKind),
          inArray(documentLoroWindows.localId, batch),
        ),
      )
      .run();
    await tx
      .delete(documentLoroIsolation)
      .where(
        and(
          eq(documentLoroIsolation.appKind, appKind),
          inArray(documentLoroIsolation.localId, batch),
        ),
      )
      .run();
  }
}
