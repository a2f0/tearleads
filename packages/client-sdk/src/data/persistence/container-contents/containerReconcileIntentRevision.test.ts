import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { NO_CREATE_INTENT_HOLD } from "../../containers/shared/createIntentHoldMachine";
import type { ExecSql } from "../../sqlite/sqlSchema";
import { sqlContainerContentsPersistence } from "./containerContentsPersistence";
import { DocumentMoveIntentRepository } from "./documentMoveIntentPersistence";

const moveIntents = (execSql: ExecSql) =>
  new DocumentMoveIntentRepository(execSql);

const SAME_UPDATED_AT = "2026-09-01T12:00:00.000Z";

async function saveContainerWithIntents(input: {
  containerId: string;
  execSql: ExecSql;
  parentContainerId: string;
}) {
  await sqlContainerContentsPersistence.saveContainer(
    input.execSql,
    {
      effectiveAccessLevel: "admin",
      icon: null,
      id: input.containerId,
      metadataDocumentId: null,
      name: input.containerId,
      organizationId: "organization",
      parentId: input.parentContainerId,
    },
    null,
    {
      createIntent: {
        id: `create-${input.containerId}`,
        parentContainerId: input.parentContainerId,
      },
      localUpdatedAt: SAME_UPDATED_AT,
      moveIntent: {
        id: `move-${input.containerId}`,
        parentContainerId: input.parentContainerId,
        previousParentContainerId: "previous-parent",
      },
    },
  );
}

async function saveContainer(input: {
  containerId: string;
  execSql: ExecSql;
  parentContainerId: string | null;
}) {
  await sqlContainerContentsPersistence.saveContainer(
    input.execSql,
    {
      effectiveAccessLevel: "admin",
      icon: null,
      id: input.containerId,
      metadataDocumentId: null,
      name: input.containerId,
      organizationId: "organization",
      parentId: input.parentContainerId,
    },
    null,
    { localUpdatedAt: SAME_UPDATED_AT },
  );
}

test("same-timestamp document reassignment rotates every affected intent revision", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-document-reassignment-intent-revision",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await moveIntents(execSql).enqueueMoveIntent({
      documentId: "source-document",
      id: "stale-source-revision",
      localId: "source-local",
      sourceContainerId: "local-root",
      targetContainerId: "other-container",
    });
    await moveIntents(execSql).enqueueMoveIntent({
      documentId: "target-document",
      id: "stale-target-revision",
      localId: "target-local",
      sourceContainerId: "other-container",
      targetContainerId: "local-root",
    });
    await execSql(
      `UPDATE local_intents SET updated_at = ? WHERE lane = 'document.placement'`,
      [SAME_UPDATED_AT],
    );
    const before = await moveIntents(execSql).listPendingMoveIntents();

    await sqlContainerContentsPersistence.reassignContainerDocuments(execSql, {
      fromContainerId: "local-root",
      toContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });

    const after = await moveIntents(execSql).listPendingMoveIntents();
    expect(after).toHaveLength(2);
    expect(new Set(after.map((intent) => intent.id)).size).toBe(2);
    for (const previous of before) {
      const current = after.find(
        (intent) => intent.documentId === previous.documentId,
      );
      expect(current?.id).not.toBe(previous.id);
      expect(current?.updatedAt).toBe(previous.updatedAt);
      expect(
        await moveIntents(execSql).markMoveIntentSynced({
          documentId: previous.documentId,
          expectedIntentId: previous.id,
          expectedUpdatedAt: previous.updatedAt,
        }),
      ).toBe(false);
    }
    expect(after).toEqual([
      expect.objectContaining({
        documentId: "source-document",
        sourceContainerId: "remote-root",
      }),
      expect.objectContaining({
        documentId: "target-document",
        targetContainerId: "remote-root",
      }),
    ]);
  } finally {
    close();
  }
});

test("same-timestamp root repair rotates descendant create and move revisions", async () => {
  const { close, execSql } = await createTestExecSql(
    "root-repair-intent-revision",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await saveContainer({
      containerId: "local-root",
      execSql,
      parentContainerId: null,
    });
    await saveContainer({
      containerId: "remote-root",
      execSql,
      parentContainerId: null,
    });
    await saveContainerWithIntents({
      containerId: "descendant",
      execSql,
      parentContainerId: "local-root",
    });
    const [previousCreate] =
      await sqlContainerContentsPersistence.listPendingCreateIntents(execSql);
    const [previousMove] =
      await sqlContainerContentsPersistence.listUnsyncedMoveIntents(execSql);
    if (!previousCreate || !previousMove) {
      throw new Error("Expected descendant intents");
    }

    await sqlContainerContentsPersistence.reconcileLocalRootContainer(execSql, {
      descendantReparents: [
        {
          containerId: "descendant",
          parentContainerId: "remote-root",
          updateCreateIntent: true,
        },
      ],
      localRootContainerId: "local-root",
      remoteOrganizationId: "organization",
      remoteRootContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });

    const [currentCreate] =
      await sqlContainerContentsPersistence.listPendingCreateIntents(execSql);
    const [currentMove] =
      await sqlContainerContentsPersistence.listUnsyncedMoveIntents(execSql);
    expect(currentCreate).toMatchObject({
      containerId: "descendant",
      parentContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });
    expect(currentMove).toMatchObject({
      containerId: "descendant",
      parentContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });
    expect(currentCreate?.id).not.toBe(previousCreate.id);
    expect(currentMove?.id).not.toBe(previousMove.id);
    expect(
      await sqlContainerContentsPersistence.markCreateIntentRevisionSynced(
        execSql,
        {
          containerId: previousCreate.containerId,
          expectedIntentId: previousCreate.id,
          expectedUpdatedAt: previousCreate.updatedAt,
          remoteContainerId: "stale-remote-container",
          remoteMetadataAccessStateHash: "stale-access-state",
          remoteMetadataDocumentId: "stale-metadata-document",
          stillCurrent: () => true,
        },
      ),
    ).toBe(false);
    expect(
      await sqlContainerContentsPersistence.markMoveIntentRevisionSynced(
        execSql,
        {
          containerId: previousMove.containerId,
          expectedIntentId: previousMove.id,
          expectedUpdatedAt: previousMove.updatedAt,
          stillCurrent: () => true,
        },
      ),
    ).toBe(false);
  } finally {
    close();
  }
});

test("same-timestamp system repair gives every child intent a fresh revision", async () => {
  const { close, execSql } = await createTestExecSql(
    "system-repair-intent-revision",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await saveContainer({
      containerId: "local-system",
      execSql,
      parentContainerId: "local-root",
    });
    await saveContainer({
      containerId: "remote-system",
      execSql,
      parentContainerId: "remote-root",
    });
    for (const containerId of ["first-child", "second-child"]) {
      await saveContainerWithIntents({
        containerId,
        execSql,
        parentContainerId: "local-system",
      });
    }
    const previousCreateByContainer = new Map(
      (
        await sqlContainerContentsPersistence.listPendingCreateIntents(execSql)
      ).map((intent) => [intent.containerId, intent]),
    );
    const previousMoveByContainer = new Map(
      (
        await sqlContainerContentsPersistence.listUnsyncedMoveIntents(execSql)
      ).map((intent) => [intent.containerId, intent]),
    );

    await sqlContainerContentsPersistence.reconcileLocalSystemContainer(
      execSql,
      {
        localContainerId: "local-system",
        remoteContainerId: "remote-system",
        remoteOrganizationId: "organization",
        updatedAt: SAME_UPDATED_AT,
      },
    );

    const currentCreates =
      await sqlContainerContentsPersistence.listPendingCreateIntents(execSql);
    const currentMoves =
      await sqlContainerContentsPersistence.listUnsyncedMoveIntents(execSql);
    expect(new Set(currentCreates.map((intent) => intent.id)).size).toBe(2);
    expect(new Set(currentMoves.map((intent) => intent.id)).size).toBe(2);
    for (const current of [...currentCreates, ...currentMoves]) {
      const previous = (
        "remoteContainerId" in current
          ? previousCreateByContainer
          : previousMoveByContainer
      ).get(current.containerId);
      expect(current.id).not.toBe(previous?.id);
      expect(current.parentContainerId).toBe("remote-system");
      expect(current.updatedAt).toBe(SAME_UPDATED_AT);
    }
  } finally {
    close();
  }
});

test("a root fold records the hold on a re-homed create that waits for its parent's listing", async () => {
  const { close, execSql } = await createTestExecSql("root-repair-held-create");
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await saveContainer({
      containerId: "local-root",
      execSql,
      parentContainerId: null,
    });
    await saveContainer({
      containerId: "remote-root",
      execSql,
      parentContainerId: null,
    });
    for (const containerId of ["contacts", "folder"]) {
      await saveContainerWithIntents({
        containerId,
        execSql,
        parentContainerId: "local-root",
      });
    }

    await sqlContainerContentsPersistence.reconcileLocalRootContainer(execSql, {
      descendantReparents: [
        {
          awaitParentListing: true,
          containerId: "contacts",
          parentContainerId: "remote-root",
          updateCreateIntent: true,
        },
        {
          containerId: "folder",
          parentContainerId: "remote-root",
          updateCreateIntent: true,
        },
      ],
      localRootContainerId: "local-root",
      remoteOrganizationId: "organization",
      remoteRootContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });

    const creates =
      await sqlContainerContentsPersistence.listPendingCreateIntents(execSql);
    expect(
      creates
        .map(({ containerId, hold, lastError, parentContainerId }) => ({
          containerId,
          hold,
          lastError,
          parentContainerId,
        }))
        .sort((left, right) => (left.containerId < right.containerId ? -1 : 1)),
    ).toEqual([
      {
        containerId: "contacts",
        hold: { since: SAME_UPDATED_AT, status: "awaitingParentListing" },
        lastError: null,
        parentContainerId: "remote-root",
      },
      {
        containerId: "folder",
        hold: NO_CREATE_INTENT_HOLD,
        lastError: null,
        parentContainerId: "remote-root",
      },
    ]);
  } finally {
    close();
  }
});

test("a root fold does not fabricate a create intent for a deferred local-only descendant", async () => {
  const { close, execSql } = await createTestExecSql(
    "root-repair-deferred-local-only",
  );
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await saveContainer({
      containerId: "local-root",
      execSql,
      parentContainerId: null,
    });
    await saveContainer({
      containerId: "remote-root",
      execSql,
      parentContainerId: null,
    });
    await saveContainer({
      containerId: "deferred-contacts",
      execSql,
      parentContainerId: "local-root",
    });

    await sqlContainerContentsPersistence.reconcileLocalRootContainer(execSql, {
      descendantReparents: [
        {
          awaitParentListing: true,
          containerId: "deferred-contacts",
          parentContainerId: "remote-root",
          updateCreateIntent: true,
        },
      ],
      localRootContainerId: "local-root",
      remoteOrganizationId: "organization",
      remoteRootContainerId: "remote-root",
      updatedAt: SAME_UPDATED_AT,
    });

    expect(
      await sqlContainerContentsPersistence.listPendingCreateIntents(execSql),
    ).toEqual([]);
    const containers =
      await sqlContainerContentsPersistence.loadContainers(execSql);
    expect(
      containers.find((item) => item.container.id === "deferred-contacts")
        ?.container,
    ).toMatchObject({
      organizationId: "organization",
      parentId: "remote-root",
    });
  } finally {
    close();
  }
});
