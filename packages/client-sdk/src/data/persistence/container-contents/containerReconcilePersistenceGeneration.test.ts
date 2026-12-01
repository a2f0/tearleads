import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createExecSql, type ExecSql } from "../../sqlite/sqlSchema";
import { sqlDocumentsPersistence } from "../documents/documentsPersistence";
import { sqlContainerContentsPersistence } from "./containerContentsPersistence";
import { selectContainerWithMetadataRecord } from "./containerMetadataRows";

function trackTransactionStart(execSql: ExecSql) {
  let started = false;
  const guardedExecSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      const rows = await execSql(sql, bind, rowMode ? { rowMode } : undefined);
      if (sql.trim().toUpperCase().startsWith("BEGIN")) {
        started = true;
      }
      return { rows };
    },
  });
  return {
    execSql: guardedExecSql,
    isStarted: () => started,
  };
}

test("document reassignment rolls back when its generation changes before commit", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-document-reassignment-generation",
  );
  const tracked = trackTransactionStart(execSql);

  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.saveDocument(execSql, {
      accessEpoch: 1,
      containerId: "stale-root",
      documentId: null,
      id: "local-document",
      snapshotEndVersion: "before",
      text: "before",
    });

    await sqlContainerContentsPersistence.reassignContainerDocuments(
      tracked.execSql,
      {
        fromContainerId: "stale-root",
        stillCurrent: () => !tracked.isStarted(),
        toContainerId: "replacement-root",
      },
    );

    expect(tracked.isStarted()).toBe(true);
    await expect(
      sqlDocumentsPersistence.loadDocument(execSql, "local-document"),
    ).resolves.toMatchObject({ containerId: "stale-root" });
  } finally {
    close();
  }
});

test("system reconciliation rolls back when its generation changes before commit", async () => {
  const { close, execSql } = await createTestExecSql(
    "system-container-reconciliation-generation",
  );
  const tracked = trackTransactionStart(execSql);

  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    for (const container of [
      {
        id: "local-system",
        name: "Local system",
        organizationId: "local-organization",
        parentId: "local-root",
      },
      {
        id: "remote-system",
        name: "Remote system",
        organizationId: "remote-organization",
        parentId: "remote-root",
      },
    ]) {
      await sqlContainerContentsPersistence.saveContainer(
        execSql,
        {
          ...container,
          effectiveAccessLevel: "admin",
          icon: null,
          metadataDocumentId: null,
        },
        null,
      );
    }

    await sqlContainerContentsPersistence.reconcileLocalSystemContainer(
      tracked.execSql,
      {
        localContainerId: "local-system",
        remoteContainerId: "remote-system",
        remoteOrganizationId: "remote-organization",
        stillCurrent: () => !tracked.isStarted(),
      },
    );

    expect(tracked.isStarted()).toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(execSql, "local-system"),
    ).resolves.toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(execSql, "remote-system"),
    ).resolves.toBe(true);
  } finally {
    close();
  }
});

test("root reconciliation rolls back reparent, reassign, and delete when generation changes", async () => {
  const { close, execSql } = await createTestExecSql(
    "root-container-reconciliation-generation",
  );
  const tracked = trackTransactionStart(execSql);

  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    for (const container of [
      {
        id: "local-root",
        name: "Local root",
        organizationId: "local-organization",
        parentId: null,
      },
      {
        id: "local-child",
        name: "Local child",
        organizationId: "local-organization",
        parentId: "local-root",
      },
      {
        id: "remote-root",
        name: "Remote root",
        organizationId: "remote-organization",
        parentId: null,
      },
    ]) {
      await sqlContainerContentsPersistence.saveContainer(
        execSql,
        {
          ...container,
          effectiveAccessLevel: "admin",
          icon: null,
          metadataDocumentId: null,
        },
        null,
      );
    }
    await sqlDocumentsPersistence.saveDocument(execSql, {
      accessEpoch: 1,
      containerId: "local-root",
      documentId: null,
      id: "local-root-doc",
      snapshotEndVersion: "before",
      text: "before",
    });

    await sqlContainerContentsPersistence.reconcileLocalRootContainer(
      tracked.execSql,
      {
        descendantReparents: [
          { containerId: "local-child", parentContainerId: "remote-root" },
        ],
        localRootContainerId: "local-root",
        remoteOrganizationId: "remote-organization",
        remoteRootContainerId: "remote-root",
        stillCurrent: () => !tracked.isStarted(),
      },
    );

    expect(tracked.isStarted()).toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(execSql, "local-root"),
    ).resolves.toBe(true);
    await expect(
      selectContainerWithMetadataRecord(execSql, "local-child"),
    ).resolves.toMatchObject({
      container: {
        organizationId: "local-organization",
        parentId: "local-root",
      },
    });
    await expect(
      sqlDocumentsPersistence.loadDocument(execSql, "local-root-doc"),
    ).resolves.toMatchObject({ containerId: "local-root" });
  } finally {
    close();
  }
});

test.each<readonly [string, (execSql: ExecSql) => Promise<void>]>([
  [
    "reassign same container id",
    (execSql) =>
      sqlContainerContentsPersistence.reassignContainerDocuments(execSql, {
        fromContainerId: "same",
        toContainerId: "same",
      }),
  ],
  [
    "reassign stale generation",
    (execSql) =>
      sqlContainerContentsPersistence.reassignContainerDocuments(execSql, {
        fromContainerId: "from",
        stillCurrent: () => false,
        toContainerId: "to",
      }),
  ],
  [
    "reconcile root same container id",
    (execSql) =>
      sqlContainerContentsPersistence.reconcileLocalRootContainer(execSql, {
        descendantReparents: [],
        localRootContainerId: "same",
        remoteOrganizationId: "org",
        remoteRootContainerId: "same",
      }),
  ],
  [
    "reconcile root stale generation",
    (execSql) =>
      sqlContainerContentsPersistence.reconcileLocalRootContainer(execSql, {
        descendantReparents: [],
        localRootContainerId: "local",
        remoteOrganizationId: "org",
        remoteRootContainerId: "remote",
        stillCurrent: () => false,
      }),
  ],
  [
    "reconcile system same container id",
    (execSql) =>
      sqlContainerContentsPersistence.reconcileLocalSystemContainer(execSql, {
        localContainerId: "same",
        remoteContainerId: "same",
        remoteOrganizationId: "org",
      }),
  ],
  [
    "reconcile system stale generation",
    (execSql) =>
      sqlContainerContentsPersistence.reconcileLocalSystemContainer(execSql, {
        localContainerId: "local",
        remoteContainerId: "remote",
        remoteOrganizationId: "org",
        stillCurrent: () => false,
      }),
  ],
])("short-circuits without touching SQLite: %s", async (_label, run) => {
  let sqlCalls = 0;
  const countingExecSql = createExecSql({
    exec: async () => {
      sqlCalls += 1;
      return { rows: [] };
    },
  });

  await run(countingExecSql);

  expect(sqlCalls).toBe(0);
});
