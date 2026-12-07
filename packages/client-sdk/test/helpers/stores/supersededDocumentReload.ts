import { expect } from "bun:test";
import { createDocument, getTextValue, importSnapshot } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import type { BlobStore } from "../../../src/data/blobs/blobContracts";
import { sqlDocumentsPersistence } from "../../../src/data/persistence/documents/documentsPersistence";
import { createExecSql } from "../../../src/data/sqlite/sqlExec";
import {
  createRemoteHistoryFixture,
  noopDocumentStorePersistenceEffects,
} from "../../../src/stores/documents/documentStore/documentStore.testFixtures";
import { ensureDocumentStoreReady } from "../../../src/stores/documents/documentStore/initialization";
import { setDocumentText } from "../../../src/stores/documents/documentStore/mutations";
import {
  createDocumentStoreState,
  type DocumentStoreState,
} from "../../../src/stores/documents/documentStore/state";
import { finalizeDocumentSync } from "../../../src/stores/documents/documentStore/sync/syncFinalize";
import { captureDocumentStoreSyncGeneration } from "../../../src/stores/documents/documentStore/sync/syncGeneration";
import { requestRemoteDocumentSync } from "../../../src/stores/documents/documentStore/sync/syncRequest";
import type { DocumentsPersistence } from "../../../src/workflows/documents";
import { createDocumentSyncLoroWindow } from "../../../src/workflows/documents/sync/loroPassWindow";
import { createPrincipalPolicyOperation } from "../../../src/workflows/principals/principalPolicyService";
import {
  createRemoteHistoryRuntime,
  persistFullHistoryDocument,
} from "../workflows/remoteHistoryRuntime";

export const noopSchedule = () => undefined;

/** Drain promise microtasks until `ready()` holds without using timers. */
export async function flushMicrotasksUntil(
  ready: () => boolean,
  maxTurns = 64,
): Promise<boolean> {
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (ready()) return true;
    await Promise.resolve();
  }
  return ready();
}

async function seedInitialFixtureDocument(input: {
  readonly execSql: Parameters<typeof sqlDocumentsPersistence.saveDocument>[0];
  readonly fixture: Awaited<ReturnType<typeof createRemoteHistoryFixture>>;
  readonly localId: string;
  readonly name: string;
}): Promise<void> {
  const initial = await createDocument(`${input.name}-initial`);
  importSnapshot(initial, input.fixture.behindSnapshot);
  await persistFullHistoryDocument({
    doc: initial,
    documentId: input.fixture.writerProjection.documentId,
    execSql: input.execSql,
    localId: input.localId,
  });
  initial.free();
}

async function prepareSupersededSyncAttempt(input: {
  readonly fixture: Awaited<ReturnType<typeof createRemoteHistoryFixture>>;
  readonly state: DocumentStoreState;
}) {
  const { fixture, state } = input;
  const initialDoc = state.doc;
  const initialRecord = state.record;
  if (!initialDoc || !initialRecord) {
    throw new Error("Expected initialized document store");
  }
  const generation = captureDocumentStoreSyncGeneration(state, initialDoc);
  if (!generation) throw new Error("Expected current sync generation");

  const attempt = await requestRemoteDocumentSync({
    currentDoc: initialDoc,
    currentRecord: initialRecord,
    encapsulationKeyPair: fixture,
    generation,
    loroWindow: createDocumentSyncLoroWindow(),
    pendingUpdates: [],
    policyOperation: createPrincipalPolicyOperation(),
    state,
    unavailableWriterLogMessage: "unexpected unavailable writer",
  });
  if (!attempt) throw new Error("Expected completed sync attempt");

  // Advance SQLite to R1 ("survives key a") so finalizing `attempt` loses CAS.
  await setDocumentText(state, noopSchedule, "survives key a");
  expect(getTextValue(initialDoc)).toBe("survives key a");

  return {
    finalize: () =>
      finalizeDocumentSync(
        state,
        initialDoc,
        initialRecord,
        attempt,
        0,
        generation,
        [],
        false,
      ),
    initialDoc,
  };
}

/**
 * Sets up a document store with an in-flight sync pass whose finalize will lose
 * its CAS (triggering a superseded reload) and lets the test intercept the
 * reload's persistence calls deterministically.
 */
export async function openSupersededReloadFixture(input: {
  readonly blobStore?: BlobStore;
  readonly logError?: (message: string | Error, cause?: unknown) => void;
  readonly name: string;
  readonly onSqlStatement?: (sql: string) => void;
  readonly wrapPersistence?: (
    base: DocumentsPersistence,
  ) => DocumentsPersistence;
}) {
  const { close, execSql: rawExecSql } = await createTestExecSql(input.name);
  const execSql = input.onSqlStatement
    ? createExecSql({
        exec: async ({ bind, rowMode, sql }) => {
          input.onSqlStatement?.(sql);
          const rows = await rawExecSql(
            sql,
            bind,
            rowMode ? { rowMode } : undefined,
          );
          return { rows };
        },
      })
    : rawExecSql;
  await sqlDocumentsPersistence.ensureSchema(rawExecSql);
  const fixture = await createRemoteHistoryFixture();
  const localId = `${input.name}-local`;
  await seedInitialFixtureDocument({
    execSql: rawExecSql,
    fixture,
    localId,
    name: input.name,
  });
  const baseRuntime = createRemoteHistoryRuntime({
    execSql,
    fixture,
    requireRawHistory: false,
  });
  const runtime = {
    ...baseRuntime,
    infra: {
      ...baseRuntime.infra,
      ...(input.blobStore ? { blobStore: input.blobStore } : {}),
    },
    util: {
      ...baseRuntime.util,
      ...(input.logError ? { logError: input.logError } : {}),
    },
  };
  const persistence = input.wrapPersistence
    ? input.wrapPersistence(sqlDocumentsPersistence)
    : sqlDocumentsPersistence;
  const state = createDocumentStoreState(
    localId,
    runtime,
    persistence,
    noopDocumentStorePersistenceEffects,
    fixture.writerProjection.documentId,
  );
  expect(await ensureDocumentStoreReady(state, noopSchedule)).toBe(true);
  const syncRequests = { count: 0 };
  state.syncLane = {
    requestSync: () => {
      syncRequests.count += 1;
    },
  } as NonNullable<typeof state.syncLane>;
  const { finalize, initialDoc } = await prepareSupersededSyncAttempt({
    fixture,
    state,
  });
  const reopen = async (): Promise<DocumentStoreState> => {
    const reopened = createDocumentStoreState(
      localId,
      runtime,
      sqlDocumentsPersistence,
      noopDocumentStorePersistenceEffects,
      fixture.writerProjection.documentId,
    );
    expect(await ensureDocumentStoreReady(reopened, noopSchedule)).toBe(true);
    return reopened;
  };
  return {
    close,
    execSql,
    finalize,
    initialDoc,
    localId,
    reopen,
    state,
    syncRequests,
  };
}
