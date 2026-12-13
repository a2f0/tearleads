import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import {
  createTestTearleads,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import { registerViaEngine } from "./engineAuthActions";
import { runEngineRemoteAuthWorkflow } from "./engineRemoteWorkflow";

test("registerViaEngine refuses locally bound key before network dispatch and aborted workflow IDs stay consumed", async () => {
  const tearleads = await createTestTearleads({ authenticated: false });
  let remoteRegisterCalls = 0;
  let pushHandlers: EngineTransportPushHandlers | null = null;
  let nextDispatched = 0;

  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "getBoundUserId") {
        return { kind: "boundUserId", userId: "already-bound-user" };
      }
      if (command.method === "remoteAuthWorkflow") {
        if (command.input.operation === "register") {
          remoteRegisterCalls += 1;
        }
        nextDispatched += 1;
        if (nextDispatched === 1) {
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({ pendingHttpRequestId: 77 }),
          };
        }
        // Second call starts with no pendingHttpRequestId; stale id 77 arrives
        // first and must be ignored because call 1 recorded id 77 on abort.
        queueMicrotask(() => {
          pushHandlers?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: { stale: true },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "listSessions",
                requestId: 77,
              },
            }),
          );
          pushHandlers?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: { sessions: [] },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "listSessions",
                requestId: 78,
              },
            }),
          );
        });
        return { kind: "syncStatus", status: makeBaseSyncStatus() };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  });

  try {
    const outcome = await registerViaEngine(
      client,
      tearleads,
      "https://api.example.test",
      {
        acceptedLegalTermsVersion: "2026-01",
        deviceDescriptor: { os: "macOS", platform: "web" },
      },
    );
    expect(outcome).toEqual({
      status: "identity-already-bound",
      userId: "already-bound-user",
    });
    expect(remoteRegisterCalls).toBe(0);

    const abortController = new AbortController();
    const aborted = runEngineRemoteAuthWorkflow(
      client,
      { operation: "listSessions" },
      { signal: abortController.signal, timeoutMs: 10_000 },
    );
    await Promise.resolve();
    abortController.abort();
    await expect(aborted).rejects.toThrow("aborted");

    const second = await runEngineRemoteAuthWorkflow(
      client,
      { operation: "listSessions" },
      { timeoutMs: 2_000 },
    );
    expect(second).toEqual({ sessions: [] });
  } finally {
    await client.close();
    tearleads.dispose();
  }
});
