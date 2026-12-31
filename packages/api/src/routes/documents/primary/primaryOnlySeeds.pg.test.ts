import { expect, test } from "bun:test";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  createPlannedMetadataDocumentSeed,
  createSeededDocumentRequest,
} from "../../../../test/helpers/documents/createDocumentFixtures";
import { withPrimaryOnlyDatabase } from "../../../../test/helpers/documents/primaryOnlyFixtures";
import { listStoredDocumentUpdateIds } from "../../../../test/helpers/documents/routeFixtures";
import { registeredRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import {
  commitLsnEvents,
  traceSyncQueries,
} from "../../../../test/helpers/syncQueryTrace";
import { runCreateContainerWithMetadataDocumentWorkflow } from "../../../workflows/containers/mutations/createContainerWithMetadataDocument";
import { runCreateDocumentWorkflow } from "../../../workflows/documents/mutations/createDocument";

function holdCommit(database: ApiDatabase) {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const transaction: ApiDatabase["transaction"] = (callback, config) =>
    database.transaction(async (tx) => {
      const result = await callback(tx);
      entered.resolve();
      await released.promise;
      return result;
    }, config);
  return {
    beforeCommit: entered.promise,
    release: () => released.resolve(),
    database: new Proxy(database, {
      get(target, property, receiver) {
        return property === "transaction"
          ? transaction
          : Reflect.get(target, property, receiver);
      },
    }),
  };
}

async function seedPlan(kind: "document" | "metadata") {
  const { owner, root } = await registeredRoot();
  const identity = { fingerprint: owner.fingerprint, userId: owner.userId };
  if (kind === "document") {
    const { documentId, request, updateId } = await createSeededDocumentRequest(
      { owner, root },
    );
    return {
      documentId,
      updateId,
      run: async (database: ApiDatabase) => {
        const result = await runCreateDocumentWorkflow(database, {
          ...identity,
          request,
        });
        return result.response.initialSync;
      },
    };
  }
  const { container, document, metadataDocument, seed } =
    await createPlannedMetadataDocumentSeed({ owner, root });
  return {
    documentId: document.id,
    updateId: seed.id,
    run: async (database: ApiDatabase) => {
      const result = await runCreateContainerWithMetadataDocumentWorkflow(
        database,
        {
          ...identity,
          request: {
            container,
            metadataDocument,
            initialMetadataSync: {
              outgoingUpdates: seed.request.outgoingUpdates,
            },
          },
        },
      );
      return result.response.metadataDocument.initialSync;
    },
  };
}

const { API_DATABASE } = process.env;
const pgTest = test.skipIf(API_DATABASE !== "postgres");

pgTest.each(["document", "metadata"] as const)(
  "primary-only %s seed acknowledges only after real commit",
  (kind) =>
    withPrimaryOnlyDatabase(async (primaryDb) => {
      const plan = await seedPlan(kind);
      const { events, result } = await traceSyncQueries(
        primaryDb,
        async (database) => {
          const held = holdCommit(database);
          let settled = false;
          const pending = plan.run(held.database).finally(() => {
            settled = true;
          });
          try {
            await Promise.race([
              held.beforeCommit,
              pending.then(() => {
                throw new Error("Workflow returned before the commit barrier");
              }),
            ]);
            expect(settled).toBe(false);
            expect(await listStoredDocumentUpdateIds(plan.documentId)).toEqual(
              [],
            );
            expect(settled).toBe(false);
          } finally {
            held.release();
            await pending.catch(() => {});
          }
          return pending;
        },
      );
      expect(result).toEqual({
        acceptedOutgoingUpdateIds: [plan.updateId],
        commitLsn: "0/0",
        commitLsnMode: "untracked",
      });
      expect(await listStoredDocumentUpdateIds(plan.documentId)).toEqual([
        plan.updateId,
      ]);
      expect(commitLsnEvents(events)).toEqual([]);
      expect(events).toContainEqual({ kind: "committed" });
    }),
);
