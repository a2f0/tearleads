import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { DocumentContainerProjectionRepository } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import {
  applyDocumentPlacementIntentCancellationInTransaction,
  planDocumentPlacementIntentCancellation,
  StaleDocumentMoveCancelError,
} from "../../../data/persistence/container-contents/documentMoveIntentCancel";
import { DocumentMoveIntentRepository } from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { saveTestSyncedContainer } from "../documentQueries/documentQueries.testFixtures";
import {
  classifyDocumentMoveFailure,
  createDocumentMoveFailureState,
  recordDocumentMoveFailure,
} from "./documentMoveFailure";

const T0 = "2026-12-05T00:00:00.000Z";

test("classifyDocumentMoveFailure prioritizes unavailable > partial > carried-rekey > permission > 2FA", () => {
  const denied = createDocumentMoveFailureState();
  recordDocumentMoveFailure(denied, {
    message: "Forbidden",
    status: 403,
  });
  expect(classifyDocumentMoveFailure(denied)).toBe("move_access_denied");
  expect(classifyDocumentMoveFailure(denied, { partial: true })).toBe(
    "move_partially_applied",
  );
  expect(
    classifyDocumentMoveFailure(denied, { partial: true, unavailable: true }),
  ).toBe("destination_deleted");

  const twoFactor = createDocumentMoveFailureState();
  recordDocumentMoveFailure(twoFactor, {
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    message: "2FA required",
    status: 403,
  });
  expect(classifyDocumentMoveFailure(twoFactor)).toBe("two_factor_required");
  expect(classifyDocumentMoveFailure(twoFactor, { partial: true })).toBe(
    "move_partially_applied",
  );
});

test("applyDocumentPlacementIntentCancellationInTransaction aborts on stale intent revision without reverting links", async () => {
  const { close, execSql } = await createTestExecSql("stale-move-cancel-cas");
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await saveTestSyncedContainer({
      execSql,
      id: "folder-src",
      name: "Src",
      organizationId: "org-1",
      parentId: "root",
      timestamp: T0,
    });
    await saveTestSyncedContainer({
      execSql,
      id: "folder-dst",
      name: "Dst",
      organizationId: "org-1",
      parentId: "root",
      timestamp: T0,
    });
    const linksRepo = new DocumentContainerProjectionRepository(execSql);
    const moveIntents = new DocumentMoveIntentRepository(execSql);
    await linksRepo.replaceDocumentLinksBatch([
      { containerIds: ["folder-dst"], documentId: "doc-1" },
    ]);
    await moveIntents.enqueueMoveIntent({
      documentId: "doc-1",
      localId: "local-1",
      sourceContainerId: "folder-src",
      targetContainerId: "folder-dst",
    });
    await moveIntents.recordMoveIntentError({
      code: "move_access_denied",
      denied: true,
      documentId: "doc-1",
      message: "Denied (403)",
    });

    const plan = await planDocumentPlacementIntentCancellation(
      execSql,
      "local-1",
    );
    expect(plan).not.toBeNull();
    if (!plan) return;

    // Simulate a concurrent sync pass settling the move before the cancel commits.
    const [expected] = plan.expectedIntents;
    if (!expected) throw new Error("Expected planned intent revision");
    expect(
      await moveIntents.markMoveIntentSynced({
        documentId: "doc-1",
        expectedIntentId: expected.id,
        expectedUpdatedAt: expected.updatedAt,
      }),
    ).toBe(true);

    await expect(
      applyDocumentPlacementIntentCancellationInTransaction(execSql, plan),
    ).rejects.toBeInstanceOf(StaleDocumentMoveCancelError);
    // Committed link to folder-dst stays intact.
    expect(await linksRepo.listLinkedContainerIds("doc-1")).toEqual([
      "folder-dst",
    ]);
  } finally {
    close();
  }
});
