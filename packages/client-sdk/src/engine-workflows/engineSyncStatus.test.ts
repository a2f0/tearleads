import { expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  isEngineDocumentSyncSettled,
  isEngineSyncRetrying,
} from "./engineSyncStatus";

function syncStatus(
  overrides: Partial<EngineWasmSyncStatus> = {},
): EngineWasmSyncStatus {
  return {
    authenticated: true,
    credentialsInstalled: true,
    effects: [],
    lastLaneErrors: {},
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "disconnected",
    treeReady: true,
    ...overrides,
  };
}

const UNREACHABLE = {
  "struct:intents": "network request failed: Failed to fetch",
};

test("sync is retrying while a lane fails without a refusal", () => {
  expect(isEngineSyncRetrying(syncStatus())).toBe(false);
  expect(
    isEngineSyncRetrying(syncStatus({ lastLaneErrors: UNREACHABLE })),
  ).toBe(true);
  expect(
    isEngineSyncRetrying(
      syncStatus({
        lastLaneErrors: UNREACHABLE,
        primaryAttention: "server_rejected",
      }),
    ),
  ).toBe(false);
  expect(
    isEngineSyncRetrying(
      syncStatus({ lastLaneErrors: UNREACHABLE, lifecycle: "logged_out" }),
    ),
  ).toBe(false);
  expect(
    isEngineSyncRetrying(syncStatus({ sessionStanding: "renewing" })),
  ).toBe(true);
  expect(
    isEngineSyncRetrying(
      syncStatus({
        primaryAttention: "server_rejected",
        sessionStanding: "renewing",
      }),
    ),
  ).toBe(false);
  expect(
    isEngineSyncRetrying(
      syncStatus({
        lastLaneErrors: UNREACHABLE,
        sessionStanding: "sign_in_required",
      }),
    ),
  ).toBe(false);
});

test("a document without a server id is not settled while its creation is retried", () => {
  const settled = (overrides: Partial<EngineWasmSyncStatus>) =>
    isEngineDocumentSyncSettled(syncStatus(overrides), "local-1", null);
  expect(settled({})).toBe(true);
  expect(settled({ lastLaneErrors: UNREACHABLE })).toBe(false);
  expect(settled({ sessionStanding: "renewing" })).toBe(false);
  expect(settled({ sessionStanding: "sign_in_required" })).toBe(false);
  expect(
    settled({
      lastLaneErrors: UNREACHABLE,
      sessionStanding: "sign_in_required",
    }),
  ).toBe(false);
  expect(settled({ primaryAttention: "server_rejected" })).toBe(false);
});
