import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { insertQueuedUpdateRows } from "../../../../test/helpers/data/queuedUpdateRows";
import { countingExecSql } from "../../../../test/helpers/data/statementCounting";
import { sqlContainerContentsPersistence } from "./containerContentsPersistence";
import {
  selectContainerMetadataRecord,
  selectContainerWithMetadataRecord,
} from "./containerMetadataRows";
import { loadContainerById } from "./containerPersistence";

const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";

test("a settling metadata mutation reads the structural intents once", async () => {
  const { close, execSql } = await createTestExecSql(
    "metadata-mutation-structural-read",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const container = {
      effectiveAccessLevel: "write" as const,
      icon: null,
      id: "container-1",
      metadataDocumentId: "metadata-1",
      name: "Container",
      organizationId: "organization-1",
      parentId: null,
    };
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      container,
      {
        accessEpoch: 1,
        accessStateHash: "access-1",
        documentId: "metadata-1",
        id: container.id,
        metadataUpdates: "",
        snapshotEndVersion: "",
      },
      {
        localUpdatedAt: T1,
        serverTimestamps: { createdAt: T1, updatedAt: T1 },
      },
    );
    await insertQueuedUpdateRows(execSql, [
      { appKind: "container-metadata", id: "rename", localId: container.id },
    ]);
    const state =
      await sqlContainerContentsPersistence.loadContainerMetadataState(
        execSql,
        container.id,
      );
    if (!state?.record) throw new Error("Expected metadata state");
    const counted = countingExecSql(execSql);
    await sqlContainerContentsPersistence.ensureSchema(counted.execSql);
    const { record } = state;
    const results: Array<{ committed: boolean }> = [];
    const statements = await counted.count(async () => {
      const result =
        await sqlContainerContentsPersistence.commitMetadataMutation(
          counted.execSql,
          {
            acceptedPendingUpdateIds: ["rename"],
            container: { ...state.container, name: "Renamed" },
            expectedContainer: state.container,
            expectedRecord: record,
            preserveDurableStructureWhenPending: true,
            record: { ...record, metadataUpdates: "renamed" },
            saveOptions: { localUpdatedAt: T2 },
            settleAcceptedPendingOnConflict: true,
          },
        );
      results.push(result);
    });
    expect(results).toMatchObject([{ committed: true }]);
    // The container + metadata + checkpoint read is one joined statement, and
    // the settled queue and structural intent read share one read.
    expect(statements).toBe(12);
  } finally {
    close();
  }
});

test("selectContainerWithMetadataRecord matches loadContainerById plus selectContainerMetadataRecord with and without metadata rows", async () => {
  const { close, execSql } = await createTestExecSql(
    "select-container-with-metadata-equivalence",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "write",
        icon: null,
        id: "with-record",
        metadataDocumentId: "meta-doc-1",
        name: "With Record",
        organizationId: "org-1",
        parentId: null,
      },
      {
        accessEpoch: 2,
        accessStateHash: "hash-2",
        documentId: "meta-doc-1",
        id: "with-record",
        metadataUpdates: "c25hcHNob3Q=",
        snapshotEndVersion: "",
      },
      {
        localUpdatedAt: T1,
        serverTimestamps: { createdAt: T1, updatedAt: T2 },
      },
    );
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "read",
        icon: null,
        id: "without-record",
        metadataDocumentId: null,
        name: "Without Record",
        organizationId: "org-1",
        parentId: "with-record",
      },
      null,
      { localUpdatedAt: T1 },
    );

    for (const id of ["with-record", "without-record"]) {
      const joined = await selectContainerWithMetadataRecord(execSql, id);
      const container = await loadContainerById(execSql, id);
      const record = await selectContainerMetadataRecord(execSql, id);
      expect(joined).toEqual(container ? { container, record } : null);
    }
    expect(
      await selectContainerWithMetadataRecord(execSql, "missing-container"),
    ).toBeNull();
  } finally {
    close();
  }
});
