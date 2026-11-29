import { and, eq, inArray } from "drizzle-orm";
import type { DomainScope } from "../shared/domainScope";
import {
  organizationSyncPauses,
  organizationSyncPauseTables,
  organizationSyncResumeResets,
} from "../sqlite/schema/organizationSyncPauseSchema";
import {
  sqliteInsertBatchSize,
  sqliteRowsPerStatement,
} from "../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../sqlite/sqliteUpsert";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../sqlite/sqlSchema";
import {
  organizationSyncPausesUnreadable,
  transitionOrganizationSyncPauseRead,
  UNREAD_ORGANIZATION_SYNC_PAUSES,
} from "./organizationSyncPauseReadMachine";
import {
  EMPTY_ORGANIZATION_SYNC_PAUSE_MAP,
  type OrganizationSyncPauseEvent,
  type OrganizationSyncPauseMap,
  selectPausedOrganizationIds,
  selectPendingResumeResets,
  transitionOrganizationSyncPauseMap,
} from "./organizationSyncPauseStateMachine";
import { requestAllDomainSyncLanes } from "./syncCoordinator";

/** The container fields the pause rule reads. */
export interface OrganizationSyncPauseSubject {
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly systemSlot?: string | null | undefined;
}

/**
 * Whether a container keeps listing while its organization is paused: only
 * the organization's parentless system root, the metadata root every Members
 * recipient reads, so a device that has never synced the organization still
 * lists it and can resume it. Its documents are held like any other once
 * pulled.
 */
function syncsWhileOrganizationPaused(
  container: OrganizationSyncPauseSubject,
): boolean {
  return container.parentId === null && Boolean(container.systemSlot);
}

export interface OrganizationSyncPauseChange {
  readonly paused: readonly string[];
  readonly resumed: readonly string[];
}

/**
 * Which organizations this user paused syncing on this device, for one domain
 * scope. Sync reads it synchronously once `load` has settled; the persisted
 * set lets a device that starts offline keep honoring a pause.
 */
export interface OrganizationSyncPauses {
  /** Loads the persisted set once; concurrent and later calls share it. */
  load(execSql: ExecSql): Promise<void>;
  isOrganizationPaused(organizationId: string): boolean;
  /**
   * Whether the organization's uploads and document pulls are held: it is
   * paused, or the last read of the persisted set failed. A device that
   * cannot read its pauses cannot tell which organizations to hold, so it
   * holds them all, leaving local edits queued, until a read succeeds.
   */
  holdsSync(organizationId: string): boolean;
  /**
   * Whether sync skips this container: every container of a paused
   * organization except its metadata root. The session's active organization
   * is held like any other; its content is already on the device.
   */
  isContainerPaused(container: OrganizationSyncPauseSubject): boolean;
  pausedOrganizationIds(): ReadonlySet<string>;
  /**
   * Organizations resumed from a local pause that still owe one completed
   * full-tree remote container crawl, keyed by each resume's unique nonce.
   */
  pendingResumeResets(): ReadonlyMap<string, string>;
  /**
   * Clears durable resume-reset markers whose stored nonces still match
   * `expectedResets`, so a crawl that predates a newer pause/resume cycle
   * never clears the newer cycle's owed reset.
   */
  clearResumeResets(
    execSql: ExecSql,
    expectedResets: ReadonlyMap<string, string>,
    options?: { readonly stillCurrent?: (() => boolean) | undefined },
  ): Promise<boolean>;
  /** Persists exactly this set and reports which organizations changed. */
  replace(
    execSql: ExecSql,
    organizationIds: Iterable<string>,
  ): Promise<OrganizationSyncPauseChange>;
  subscribe(listener: () => void): () => void;
  /**
   * Runs membership work for this scope one task at a time, so a membership
   * read that started before a pause or resume cannot apply after it.
   * Re-entrant calls from inside a task would wait on themselves.
   */
  runExclusive<T>(task: () => Promise<T>): Promise<T>;
}

const RESUME_RESET_DELETE_BATCH_SIZE = sqliteRowsPerStatement(1);

async function writeResumeResetDeltaInTransaction(
  tx: ClientSQLiteTransactionScope,
  paused: readonly string[],
  resumed: readonly { organizationId: string; resumeNonce: string }[],
): Promise<void> {
  for (
    let index = 0;
    index < paused.length;
    index += RESUME_RESET_DELETE_BATCH_SIZE
  ) {
    await tx
      .delete(organizationSyncResumeResets)
      .where(
        inArray(
          organizationSyncResumeResets.organizationId,
          paused.slice(index, index + RESUME_RESET_DELETE_BATCH_SIZE),
        ),
      )
      .run();
  }
  const insertBatchSize = sqliteInsertBatchSize(organizationSyncResumeResets);
  for (let index = 0; index < resumed.length; index += insertBatchSize) {
    await tx
      .insert(organizationSyncResumeResets)
      .values(resumed.slice(index, index + insertBatchSize))
      .onConflictDoUpdate({
        target: organizationSyncResumeResets.organizationId,
        set: {
          resumeNonce: excludedValue(organizationSyncResumeResets.resumeNonce),
        },
      })
      .run();
  }
}

/** Persistence for organization sync pauses, bound to one executor. */
class OrganizationSyncPauseRepository {
  private readonly execSql: ExecSql;

  constructor(execSql: ExecSql) {
    this.execSql = execSql;
  }

  async readState(): Promise<{
    readonly paused: Set<string>;
    readonly resumeResets: Map<string, string>;
  }> {
    await ensureSqlTables(this.execSql, organizationSyncPauseTables);
    const { db } = getClientSQLitePersistenceRuntime(this.execSql);
    const [pauseRows, resetRows] = await Promise.all([
      db
        .select({ organizationId: organizationSyncPauses.organizationId })
        .from(organizationSyncPauses),
      db
        .select({
          organizationId: organizationSyncResumeResets.organizationId,
          resumeNonce: organizationSyncResumeResets.resumeNonce,
        })
        .from(organizationSyncResumeResets),
    ]);
    return {
      paused: new Set(pauseRows.map((row) => row.organizationId)),
      resumeResets: new Map(
        resetRows.map((row) => [row.organizationId, row.resumeNonce]),
      ),
    };
  }

  async listPendingResumeResetOrganizationIds(): Promise<ReadonlySet<string>> {
    await ensureSqlTables(this.execSql, organizationSyncPauseTables);
    const rows = await getClientSQLitePersistenceRuntime(this.execSql)
      .db.select({
        organizationId: organizationSyncResumeResets.organizationId,
      })
      .from(organizationSyncResumeResets);
    return new Set(rows.map((row) => row.organizationId));
  }

  // One transaction replaces the whole pause set and updates resume-reset
  // obligations atomically, so a failed write keeps the previous state in
  // force; inserts and deletes go in batches within SQLite's bind budget.
  async writePauseChange(input: {
    readonly nextPaused: ReadonlySet<string>;
    readonly paused: readonly string[];
    readonly resumed: readonly {
      organizationId: string;
      resumeNonce: string;
    }[];
  }): Promise<void> {
    await runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      await ensureSqlTables(lockedExecSql, organizationSyncPauseTables);
      const ids = [...input.nextPaused];
      const batchSize = sqliteInsertBatchSize(organizationSyncPauses);
      await getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async (tx) => {
          await tx.delete(organizationSyncPauses).run();
          for (let index = 0; index < ids.length; index += batchSize) {
            await tx
              .insert(organizationSyncPauses)
              .values(
                ids
                  .slice(index, index + batchSize)
                  .map((organizationId) => ({ organizationId })),
              )
              .run();
          }
          await writeResumeResetDeltaInTransaction(
            tx,
            input.paused,
            input.resumed,
          );
        },
      );
    });
  }

  async deleteMatchingResumeResets(
    expectedResets: ReadonlyMap<string, string>,
    options?: { readonly stillCurrent?: (() => boolean) | undefined },
  ): Promise<boolean> {
    if (expectedResets.size === 0) return true;
    return runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      await ensureSqlTables(lockedExecSql, organizationSyncPauseTables);
      const runtime = getClientSQLitePersistenceRuntime(lockedExecSql);
      const runDelete = async (tx: ClientSQLiteTransactionScope) => {
        for (const [organizationId, resumeNonce] of expectedResets) {
          await tx
            .delete(organizationSyncResumeResets)
            .where(
              and(
                eq(organizationSyncResumeResets.organizationId, organizationId),
                eq(organizationSyncResumeResets.resumeNonce, resumeNonce),
              ),
            )
            .run();
        }
      };
      if (!options?.stillCurrent) {
        await runtime.transaction(runDelete);
        return true;
      }
      return (await runtime.guardedTransaction(runDelete, options.stillCurrent))
        .committed;
    });
  }
}

interface OrganizationSyncPauseStoreState {
  entries: OrganizationSyncPauseMap;
  pausedIds: ReadonlySet<string>;
  resumeResets: ReadonlyMap<string, string>;
}

function dispatchPauseEntries(
  state: OrganizationSyncPauseStoreState,
  event: OrganizationSyncPauseEvent,
): void {
  state.entries = transitionOrganizationSyncPauseMap(state.entries, event);
  state.pausedIds = selectPausedOrganizationIds(state.entries);
  state.resumeResets = selectPendingResumeResets(state.entries);
}

async function applyPauseReplacement(input: {
  readonly execSql: ExecSql;
  readonly load: (execSql: ExecSql) => Promise<void>;
  readonly next: ReadonlySet<string>;
  readonly notify: () => void;
  readonly state: OrganizationSyncPauseStoreState;
}): Promise<OrganizationSyncPauseChange> {
  await input.load(input.execSql);
  const { state } = input;
  const change = {
    paused: [...input.next].filter((id) => !state.pausedIds.has(id)).sort(),
    resumed: [...state.pausedIds].filter((id) => !input.next.has(id)).sort(),
  };
  if (change.paused.length === 0 && change.resumed.length === 0) {
    return change;
  }
  const resumedEntries = change.resumed.map((organizationId) => ({
    organizationId,
    resumeNonce: crypto.randomUUID(),
  }));
  await new OrganizationSyncPauseRepository(input.execSql).writePauseChange({
    nextPaused: input.next,
    paused: change.paused,
    resumed: resumedEntries,
  });
  dispatchPauseEntries(state, {
    paused: change.paused,
    resumed: resumedEntries,
    type: "replaced",
  });
  input.notify();
  return change;
}

async function applyClearResumeResets(input: {
  readonly execSql: ExecSql;
  readonly expectedResets: ReadonlyMap<string, string>;
  readonly load: (execSql: ExecSql) => Promise<void>;
  readonly options?:
    | { readonly stillCurrent?: (() => boolean) | undefined }
    | undefined;
  readonly state: OrganizationSyncPauseStoreState;
}): Promise<boolean> {
  await input.load(input.execSql);
  const committed = await new OrganizationSyncPauseRepository(
    input.execSql,
  ).deleteMatchingResumeResets(input.expectedResets, input.options);
  if (committed) {
    dispatchPauseEntries(input.state, {
      expectedResets: input.expectedResets,
      type: "cleared",
    });
  }
  return committed;
}

function createPromiseQueue() {
  let tail: Promise<void> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function createOrganizationSyncPauses(
  domainScope: DomainScope,
): OrganizationSyncPauses {
  const state: OrganizationSyncPauseStoreState = {
    entries: EMPTY_ORGANIZATION_SYNC_PAUSE_MAP,
    pausedIds: new Set(),
    resumeResets: new Map(),
  };
  let read = UNREAD_ORGANIZATION_SYNC_PAUSES;
  const enqueueReplace = createPromiseQueue();
  const enqueueExclusive = createPromiseQueue();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const pauses: OrganizationSyncPauses = {
    load(execSql) {
      if (read.status === "reading" || read.status === "read") return read.read;
      const reading = new OrganizationSyncPauseRepository(execSql)
        .readState()
        .then(
          (stored) => {
            dispatchPauseEntries(state, {
              paused: stored.paused,
              resumeResets: stored.resumeResets,
              type: "loaded",
            });
            const recovered = organizationSyncPausesUnreadable(read);
            read = transitionOrganizationSyncPauseRead(read, {
              type: "succeed",
            });
            // Writes held while the set could not be read left their lanes
            // idle, so every lane is re-driven.
            if (recovered) requestAllDomainSyncLanes(domainScope);
            if (stored.paused.size > 0) notify();
          },
          (error: unknown) => {
            read = transitionOrganizationSyncPauseRead(read, { type: "fail" });
            throw error;
          },
        );
      read = transitionOrganizationSyncPauseRead(read, {
        read: reading,
        type: "start",
      });
      return reading;
    },
    isOrganizationPaused: (organizationId) =>
      state.pausedIds.has(organizationId),
    holdsSync: (organizationId) =>
      organizationSyncPausesUnreadable(read) ||
      state.pausedIds.has(organizationId),
    isContainerPaused: (container) =>
      state.pausedIds.has(container.organizationId) &&
      !syncsWhileOrganizationPaused(container),
    pausedOrganizationIds: () => state.pausedIds,
    pendingResumeResets: () => state.resumeResets,
    clearResumeResets: (execSql, expectedResets, options) =>
      expectedResets.size === 0
        ? Promise.resolve(true)
        : enqueueReplace(() =>
            applyClearResumeResets({
              execSql,
              expectedResets,
              load: pauses.load,
              options,
              state,
            }),
          ),
    replace: (execSql, organizationIds) =>
      enqueueReplace(() =>
        applyPauseReplacement({
          execSql,
          load: pauses.load,
          next: new Set(organizationIds),
          notify,
          state,
        }),
      ),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    runExclusive: enqueueExclusive,
  };
  return pauses;
}

/**
 * Resumed organizations that still owe a catch-up reset crawl. Goes through
 * the scope's `OrganizationSyncPauses` singleton when `domainScope` is given,
 * falling back to a direct table read only when a caller has no scope.
 */
export async function loadPendingOrganizationSyncResumeResets(
  execSql: ExecSql,
  domainScope?: DomainScope | undefined,
): Promise<ReadonlySet<string>> {
  if (domainScope) {
    const pauses = getOrCreateOrganizationSyncPauses(domainScope);
    await pauses.load(execSql);
    return new Set(pauses.pendingResumeResets().keys());
  }
  return new OrganizationSyncPauseRepository(
    execSql,
  ).listPendingResumeResetOrganizationIds();
}

const pausesByScope = new WeakMap<DomainScope, OrganizationSyncPauses>();

/**
 * Loads the scope's paused organizations before a store starts syncing, since
 * its sync lanes read them synchronously. A failed read is reported and never
 * keeps the store from starting: the store opens and takes local edits, and
 * every organization's sync stays held (see `holdsSync`) until a later read,
 * such as the one hydration and discovery make before they fetch, succeeds.
 */
export async function loadOrganizationSyncPausesBeforeSync(input: {
  readonly domainScope: DomainScope;
  readonly execSql: ExecSql;
  readonly log: (message: string) => void;
}): Promise<void> {
  try {
    await getOrCreateOrganizationSyncPauses(input.domainScope).load(
      input.execSql,
    );
  } catch {
    input.log("Sync: could not read the organization sync pauses");
  }
}

/** The one pause set for a domain scope; a new scope starts unloaded. */
export function getOrCreateOrganizationSyncPauses(
  domainScope: DomainScope,
): OrganizationSyncPauses {
  let pauses = pausesByScope.get(domainScope);
  if (!pauses) {
    pauses = createOrganizationSyncPauses(domainScope);
    pausesByScope.set(domainScope, pauses);
  }
  return pauses;
}
