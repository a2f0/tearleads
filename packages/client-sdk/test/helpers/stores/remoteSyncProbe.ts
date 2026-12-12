import { createTestExecSql } from "@tearleads/test-utils";
import { disposeDomainSyncCoordinator } from "../../../src/data/sync/syncCoordinator";
import { createDocumentStore } from "../../../src/stores/documents/documentStore";
import {
  type DocumentsPersistence,
  defaultDocumentsPersistence,
} from "../../../src/workflows/documents";
import { createProbeRuntime } from "../workflows/remoteSyncWait";

/** A step the test parks: `wait` announces it through `entered`, then holds. */
export function createProbeGate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    wait: () => {
      entered.resolve();
      return released.promise;
    },
  };
}

/**
 * A probe runtime over a fresh documents schema. `close` disposes its sync
 * lane, then the database.
 */
export async function openProbeDatabase(
  label: string,
  input: Omit<Parameters<typeof createProbeRuntime>[0], "execSql">,
) {
  const database = await createTestExecSql(label);
  const runtime = createProbeRuntime({ ...input, execSql: database.execSql });
  const close = () => {
    disposeDomainSyncCoordinator(runtime.state.domainScope);
    database.close();
  };
  try {
    await defaultDocumentsPersistence.ensureSchema(database.execSql);
  } catch (error) {
    close();
    throw error;
  }
  return {
    close,
    createStore: (
      localId: string,
      persistence: DocumentsPersistence = defaultDocumentsPersistence,
    ) =>
      createDocumentStore(
        localId,
        runtime,
        persistence,
        input.fixture.writerProjection.documentId,
      ),
    persistedText: async (localId: string) =>
      (
        await defaultDocumentsPersistence.loadDocumentStoreState(
          database.execSql,
          localId,
        )
      ).document?.text,
    runtime,
  };
}
