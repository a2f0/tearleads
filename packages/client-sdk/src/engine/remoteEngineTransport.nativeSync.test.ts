import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { pbVarintField, rpcOk } from "./engineProtoWire.testUtils";
import { createRemoteEngineTransport, type NativeSyncPushEvent } from "./index";

describe("createRemoteEngineTransport nativeSyncTransport mode", () => {
  test("rejects configuring both syncNetwork and nativeSyncTransport", () => {
    expect(() =>
      createRemoteEngineTransport(
        { callRawProto: async () => rpcOk([]) },
        {
          nativeSyncTransport: { subscribe: () => () => undefined },
          syncNetwork: {},
        },
      ),
    ).toThrow("cannot configure both syncNetwork and nativeSyncTransport");
  });

  test("routes native push events without JS sync runner, isolates bad syncStatus proto, and unsubscribes on close", async () => {
    let listener: ((event: NativeSyncPushEvent) => void) | null = null;
    let unsubscribed = false;

    const transport = createRemoteEngineTransport(
      { callRawProto: async () => rpcOk([]) },
      {
        nativeSyncTransport: {
          subscribe(next) {
            listener = next;
            return () => {
              unsubscribed = true;
            };
          },
        },
      },
    );

    const invalidations: Array<ReadonlyArray<string>> = [];
    const statuses: string[] = [];
    const payments: string[] = [];
    const metrics: Array<unknown> = [];
    const errors: string[] = [];
    const traces: string[] = [];

    transport.subscribePushEvents?.({
      onHttpMetric: (event) => metrics.push(event),
      onInvalidateSlices: (slices) => invalidations.push(slices),
      onPaymentRequired: (orgId) => payments.push(orgId),
      onSyncError: (message) => errors.push(message),
      onSyncStatus: (status) => statuses.push(status.lifecycle),
      onSyncTrace: (message) => traces.push(message),
    });

    const emit = (event: NativeSyncPushEvent) => {
      listener?.(event);
    };
    const statusBytes = new Uint8Array([
      ...pbVarintField(1, 1), // SYNC_LIFECYCLE_ACTIVE
      ...pbVarintField(2, 1), // authenticated = true
      ...pbVarintField(4, 3), // REALTIME_STATE_ACKNOWLEDGED
      ...pbVarintField(21, 1), // SESSION_STANDING_USABLE
    ]);
    emit({ sliceKeys: ["documents", "sync-queues"], type: "invalidateSlices" });
    emit({ sliceKeys: [], type: "invalidateSlices" });
    emit({
      statusProtoBase64: bytesToBase64(statusBytes),
      type: "syncStatus",
    });
    emit({ organizationId: "org-402", type: "paymentRequired" });
    emit({
      event: {
        method: "GET",
        phase: "start",
        requestId: 7,
        url: "https://api.example.test/sync",
      },
      type: "httpMetric",
    });
    emit({ message: "native trace line", type: "syncTrace" });
    emit({ message: "native sync error", type: "syncError" });
    emit({ statusProtoBase64: "!!!not-base64!!!", type: "syncStatus" });

    expect(invalidations).toEqual([["documents", "sync-queues"]]);
    expect(statuses).toEqual(["active"]);
    expect(payments).toEqual(["org-402"]);
    expect(metrics).toEqual([
      {
        method: "GET",
        phase: "start",
        requestId: 7,
        url: "https://api.example.test/sync",
      },
    ]);
    expect(traces).toEqual(["native trace line"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe("native sync error");
    expect(errors[1]).toContain("Failed to decode native syncStatus");

    await transport.close?.();
    expect(unsubscribed).toBe(true);

    // Late events arriving after close must be dropped.
    emit({ message: "post-close error", type: "syncError" });
    expect(errors).toHaveLength(2);
  });

  test("kicks SyncStep after local writes only while native sync lifecycle is active", async () => {
    const rpcMethods: string[] = [];
    const decodeMethod = (bytes: Uint8Array): string => {
      if (bytes[0] !== 0x0a) return "";
      const len = bytes[1] ?? 0;
      return new TextDecoder().decode(bytes.subarray(2, 2 + len));
    };
    const statusField = (lifecycle: number): number[] => {
      const inner = [
        ...pbVarintField(1, lifecycle),
        ...pbVarintField(2, lifecycle === 1 ? 1 : 0),
        ...pbVarintField(4, 1),
        ...pbVarintField(21, 1),
      ];
      return [0x0a, inner.length, ...inner];
    };

    const transport = createRemoteEngineTransport(
      {
        callRawProto: async (req) => {
          const method = decodeMethod(req);
          rpcMethods.push(method);
          if (method.endsWith("/SyncInit") || method.endsWith("/SyncStep")) {
            return rpcOk(statusField(1));
          }
          if (method.endsWith("/SyncLogout")) {
            return rpcOk(statusField(2));
          }
          return rpcOk([]);
        },
      },
      {
        nativeSyncTransport: { subscribe: () => () => undefined },
      },
    );

    const emittedLifecycles: string[] = [];
    transport.subscribePushEvents?.({
      onSyncStatus: (status) => emittedLifecycles.push(status.lifecycle),
    });

    const saveDoc = () =>
      transport.execute({
        method: "saveDocument",
        params: {
          containerId: "c-1",
          documentKind: "note",
          localId: "doc-1",
          text: "hello",
        },
      });

    // Before syncStart, native sync is inactive so saveDocument must not kick SyncStep.
    await saveDoc();
    expect(rpcMethods.filter((m) => m.endsWith("/SyncStep"))).toHaveLength(0);

    // After syncStart transitions lifecycle -> active, saveDocument kicks SyncStep.
    await transport.execute({
      config: {
        apiOrigin: "https://api.example.test",
        appKind: "documents",
        deviceId: "dev-1",
        userId: "user-1",
      },
      method: "syncStart",
    });
    const stepsAfterStart = rpcMethods.filter((m) =>
      m.endsWith("/SyncStep"),
    ).length;
    await saveDoc();
    expect(rpcMethods.filter((m) => m.endsWith("/SyncStep")).length).toBe(
      stepsAfterStart + 1,
    );
    expect(emittedLifecycles).toEqual(["active", "active"]);

    // After syncLogout transitions lifecycle -> logged-out, saveDocument stops kicking SyncStep.
    await transport.execute({ method: "syncLogout" });
    const stepsAfterLogout = rpcMethods.filter((m) =>
      m.endsWith("/SyncStep"),
    ).length;
    await saveDoc();
    expect(rpcMethods.filter((m) => m.endsWith("/SyncStep")).length).toBe(
      stepsAfterLogout,
    );
    expect(emittedLifecycles).toEqual(["active", "active", "logged_out"]);

    await transport.close?.();
  });

  test("resolves local writes and emits onSyncError once when native-sync kickAfterWrite SyncStep rejects", async () => {
    const decodeMethod = (bytes: Uint8Array): string => {
      if (bytes[0] !== 0x0a) return "";
      const len = bytes[1] ?? 0;
      return new TextDecoder().decode(bytes.subarray(2, 2 + len));
    };
    const activeStatus = (): number[] => {
      const inner = [
        ...pbVarintField(1, 1),
        ...pbVarintField(2, 1),
        ...pbVarintField(4, 1),
        ...pbVarintField(21, 1),
      ];
      return [0x0a, inner.length, ...inner];
    };

    let failStep = false;
    const transport = createRemoteEngineTransport(
      {
        callRawProto: async (req) => {
          const method = decodeMethod(req);
          if (method.endsWith("/SyncInit")) {
            return rpcOk(activeStatus());
          }
          if (method.endsWith("/SyncStep")) {
            if (failStep) {
              throw new Error("native SyncStep unavailable");
            }
            return rpcOk(activeStatus());
          }
          return rpcOk([]);
        },
      },
      {
        nativeSyncTransport: { subscribe: () => () => undefined },
      },
    );

    const errors: string[] = [];
    transport.subscribePushEvents?.({
      onSyncError: (msg) => errors.push(msg),
    });

    await transport.execute({
      config: {
        apiOrigin: "https://api.example.test",
        appKind: "documents",
        deviceId: "dev-1",
        userId: "user-1",
      },
      method: "syncStart",
    });

    failStep = true;
    const saved = await transport.execute({
      method: "saveDocument",
      params: {
        containerId: "c-1",
        documentKind: "note",
        localId: "doc-err-1",
        text: "still saved",
      },
    });
    expect(saved.kind).toBe("documentSaved");
    expect(errors).toEqual(["native SyncStep unavailable"]);

    await transport.close?.();
  });
});
