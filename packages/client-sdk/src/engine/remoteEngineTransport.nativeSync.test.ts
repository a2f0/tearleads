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
});
