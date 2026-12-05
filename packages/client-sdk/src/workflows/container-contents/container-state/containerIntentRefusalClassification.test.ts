import { expect, test } from "bun:test";
import { createMockApiClient } from "@tearleads/test-utils";
import { NO_CREATE_INTENT_HOLD } from "../../../data/containers/shared/createIntentHoldMachine";
import type { SyncRefusalCode } from "../../../data/sync/syncAttention";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import { createTestContainerState } from "./containerState.testFixtures";
import { settleRefusedContainerCreate } from "./create/createIntentRefusal";
import { settleRefusedContainerMove } from "./move/moveIntentRefusal";
import { syncPendingContainerMoveIntents } from "./move/moveIntentSync";
import {
  createMoveIntentSyncState,
  type MoveIntentError,
  moveIntentRecord,
} from "./move/moveIntentSync.testFixtures";
import { readContainerWriterProjection } from "./projectionCache";
import type {
  ContainerCreateIntentSyncInput,
  ContainerMoveIntentSyncInput,
} from "./types";

test("settleRefusedContainerCreate classifies 403 and 2FA refusals with typed codes", async () => {
  const recorded: Array<{
    code?: SyncRefusalCode | null | undefined;
    message: string;
  }> = [];
  const input = {
    intent: {
      containerId: "folder-1",
      createdAt: "2026-12-05T00:00:00.000Z",
      failureCode: null,
      hold: NO_CREATE_INTENT_HOLD,
      id: "intent-1",
      intentType: "container.create" as const,
      lastAttemptedAt: null,
      lastError: null,
      parentContainerId: "root",
      remoteContainerId: null,
      remoteMetadataAccessStateHash: null,
      remoteMetadataDocumentId: null,
      syncStatus: "pending" as const,
      updatedAt: "2026-12-05T00:00:00.000Z",
    },
    isCreatePending: () => false,
    isCurrent: () => true,
    isRemoteSyncBlocked: () => false,
    requestRemoteReconciliation: () => undefined,
    state: {
      persistence: {
        ...defaultContainerContentsPersistence,
        recordCreateIntentRevisionError: async (
          _execSql: unknown,
          error: { code?: SyncRefusalCode | null; message: string },
        ) => {
          recorded.push({ code: error.code, message: error.message });
        },
      },
      runtime: { infra: { execSql: async () => [] } },
    },
  } as unknown as ContainerCreateIntentSyncInput;

  expect(
    await settleRefusedContainerCreate(input, "org-1", {
      message: "Forbidden",
      status: 403,
    }),
  ).toBe("failed");
  expect(
    await settleRefusedContainerCreate(input, "org-1", {
      code: "organization_two_factor_required",
      message: "2FA required",
      status: 403,
    }),
  ).toBe("failed");

  expect(recorded).toEqual([
    {
      code: "write_access_denied",
      message: "Remote container create was rejected or unavailable",
    },
    {
      code: "two_factor_required",
      message: "The organization requires two-factor sign-in (403)",
    },
  ]);
});

test("settleRefusedContainerMove maps 403 to move_access_denied and preserves 2FA", async () => {
  const recorded: Array<{
    code?: SyncRefusalCode | null | undefined;
    message: string;
  }> = [];
  const input = {
    intent: moveIntentRecord({ containerId: "folder-1" }),
    isCreatePending: () => false,
    isCurrent: () => true,
    isRemoteSyncBlocked: () => false,
    requestRemoteReconciliation: () => undefined,
    state: {
      persistence: {
        ...defaultContainerContentsPersistence,
        recordMoveIntentError: async (
          _execSql: unknown,
          error: { code?: SyncRefusalCode | null; message: string },
        ) => {
          recorded.push({ code: error.code, message: error.message });
        },
      },
      runtime: { infra: { execSql: async () => [] } },
    },
  } as unknown as ContainerMoveIntentSyncInput;

  expect(
    await settleRefusedContainerMove(input, "org-1", {
      message: "Forbidden",
      status: 403,
    }),
  ).toBe("failed");
  expect(
    await settleRefusedContainerMove(input, "org-1", {
      code: "organization_two_factor_required",
      message: "2FA required",
      status: 403,
    }),
  ).toBe("failed");

  expect(recorded).toEqual([
    {
      code: "move_access_denied",
      message: "Remote container move was rejected or unavailable",
    },
    {
      code: "two_factor_required",
      message: "The organization requires two-factor sign-in (403)",
    },
  ]);
});

test("readContainerWriterProjection forwards typed failure code and status through onFailure", async () => {
  const failures: Array<{
    code?: string | undefined;
    message: string;
    status: number | null;
  }> = [];
  const apiClient = createMockApiClient({
    getContainerWriterProjectionResult: async () => ({
      code: "organization_two_factor_required",
      kind: "http" as const,
      message: "Two-factor sign-in required",
      method: "POST" as const,
      ok: false as const,
      path: "/containers/writer-projections/query",
      report: () => undefined,
      status: 403,
      statusText: "Forbidden",
    }),
  });

  const projection = await readContainerWriterProjection(
    apiClient,
    "folder-1",
    () => true,
    (failure) => {
      failures.push(failure);
    },
  );
  expect(projection).toBeNull();
  expect(failures).toMatchObject([
    {
      code: "organization_two_factor_required",
      message: "Two-factor sign-in required",
      status: 403,
    },
  ]);
});

test("container move replay forwards cold-cache projection 2FA refusals to move intent failureCode", async () => {
  const errors: MoveIntentError[] = [];
  const containersById = new Map([
    ["child", createTestContainerState({ id: "child", parentId: "root" })],
    ["parent", createTestContainerState({ id: "parent", parentId: "root" })],
  ]);
  const baseState = createMoveIntentSyncState({
    containersById,
    persistence: {
      ...defaultContainerContentsPersistence,
      listUnsyncedMoveIntents: async () => [
        moveIntentRecord({ containerId: "child" }),
      ],
      recordMoveIntentError: async (_execSql, error) => {
        errors.push(error);
      },
    },
  });
  const state = {
    ...baseState,
    runtime: {
      ...baseState.runtime,
      apiClient: createMockApiClient({
        getContainerWriterProjectionResult: async () => ({
          code: "organization_two_factor_required",
          kind: "http" as const,
          message: "Two-factor sign-in required",
          method: "POST" as const,
          ok: false as const,
          path: "/containers/writer-projections/query",
          report: () => undefined,
          status: 403,
          statusText: "Forbidden",
        }),
      }),
    },
  };

  const movedCount = await syncPendingContainerMoveIntents({
    acceptedMoveRetry: { arm: () => undefined, resume: () => undefined },
    host: {
      persistContainerState: async () => {
        throw new Error("unexpected persist");
      },
      updateSnapshot: () => undefined,
    },
    isCreatePending: () => false,
    isCurrent: () => true,
    isRemoteSyncBlocked: () => false,
    requestRemoteReconciliation: () => undefined,
    state,
  });

  expect(movedCount).toBe(0);
  expect(errors).toEqual([
    expect.objectContaining({
      code: "two_factor_required",
      containerId: "child",
      message: "The organization requires two-factor sign-in (403)",
    }),
  ]);
});
