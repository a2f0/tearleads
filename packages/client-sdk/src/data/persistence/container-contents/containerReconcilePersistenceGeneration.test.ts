import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createExecSql, type ExecSql } from "../../sqlite/sqlSchema";
import { sqlDocumentsPersistence } from "../documents/documentsPersistence";
import { sqlContainerContentsPersistence } from "./containerContentsPersistence";

test("document reassignment rolls back when its generation changes before commit", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-document-reassignment-generation",
  );
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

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
      guardedExecSql,
      {
        fromContainerId: "stale-root",
        stillCurrent: () => !transactionStarted,
        toContainerId: "replacement-root",
      },
    );

    expect(transactionStarted).toBe(true);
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
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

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
      guardedExecSql,
      {
        localContainerId: "local-system",
        remoteContainerId: "remote-system",
        remoteOrganizationId: "remote-organization",
        stillCurrent: () => !transactionStarted,
      },
    );

    expect(transactionStarted).toBe(true);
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

test("root reconciliation rolls back when its generation changes before commit", async () => {
  const { close, execSql } = await createTestExecSql(
    "root-container-reconciliation-generation",
  );
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    for (const container of [
      {
        id: "local-root",
        name: "Local root",
        organizationId: "local-organization",
        parentId: null,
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

    await sqlContainerContentsPersistence.reconcileLocalRootContainer(
      guardedExecSql,
      {
        descendantReparents: [],
        localRootContainerId: "local-root",
        remoteOrganizationId: "remote-organization",
        remoteRootContainerId: "remote-root",
        stillCurrent: () => !transactionStarted,
      },
    );

    expect(transactionStarted).toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(execSql, "local-root"),
    ).resolves.toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(execSql, "remote-root"),
    ).resolves.toBe(true);
  } finally {
    close();
  }
});

test("reconcile operations short-circuit without touching SQLite when ids match or stale", async () => {
  let sqlCalls = 0;
  const countingExecSql = createExecSql({
    exec: async () => {
      sqlCalls += 1;
      return { rows: [] };
    },
  });

  await sqlContainerContentsPersistence.reassignContainerDocuments(
    countingExecSql,
    { fromContainerId: "same", toContainerId: "same" },
  );
  await sqlContainerContentsPersistence.reassignContainerDocuments(
    countingExecSql,
    {
      fromContainerId: "from",
      stillCurrent: () => false,
      toContainerId: "to",
    },
  );
  await sqlContainerContentsPersistence.reconcileLocalRootContainer(
    countingExecSql,
    {
      descendantReparents: [],
      localRootContainerId: "same",
      remoteOrganizationId: "org",
      remoteRootContainerId: "same",
    },
  );
  await sqlContainerContentsPersistence.reconcileLocalRootContainer(
    countingExecSql,
    {
      descendantReparents: [],
      localRootContainerId: "local",
      remoteOrganizationId: "org",
      remoteRootContainerId: "remote",
      stillCurrent: () => false,
    },
  );
  await sqlContainerContentsPersistence.reconcileLocalSystemContainer(
    countingExecSql,
    {
      localContainerId: "same",
      remoteContainerId: "same",
      remoteOrganizationId: "org",
    },
  );
  await sqlContainerContentsPersistence.reconcileLocalSystemContainer(
    countingExecSql,
    {
      localContainerId: "local",
      remoteContainerId: "remote",
      remoteOrganizationId: "org",
      stillCurrent: () => false,
    },
  );

  expect(sqlCalls).toBe(0);
});
