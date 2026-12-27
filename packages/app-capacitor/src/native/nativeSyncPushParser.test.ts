import { describe, expect, test } from "bun:test";
import { parseNativeSyncPushPayload } from "./nativeSyncPushParser";

describe("parseNativeSyncPushPayload", () => {
  test("parses all valid native sync push event variants and ignores malformed entries", () => {
    const payload = JSON.stringify({
      closed: false,
      epoch: 2,
      events: [
        { sliceKeys: ["explorer", "sync-queues"], type: "invalidateSlices" },
        { sliceKeys: [123], type: "invalidateSlices" },
        { statusProtoBase64: "AQID", type: "syncStatus" },
        { organizationId: "org-402", type: "paymentRequired" },
        {
          event: {
            method: "GET",
            phase: "start",
            requestId: 4,
            url: "https://api.example.test/pull",
          },
          type: "httpMetric",
        },
        {
          event: {
            method: "POST",
            outcome: "succeeded",
            phase: "finish",
            requestId: 5,
            serverTiming: "db;dur=4",
            status: 200,
            url: "https://api.example.test/push",
          },
          type: "httpMetric",
        },
        {
          event: {
            method: "POST",
            outcome: "bogus",
            phase: "finish",
            requestId: 6,
            url: "https://api.example.test/bad",
          },
          type: "httpMetric",
        },
        { message: "sync failed", type: "syncError" },
        { message: "trace detail", type: "syncTrace" },
        { type: "unknown" },
        null,
      ],
    });

    expect(parseNativeSyncPushPayload(payload)).toEqual([
      { sliceKeys: ["explorer", "sync-queues"], type: "invalidateSlices" },
      { statusProtoBase64: "AQID", type: "syncStatus" },
      { organizationId: "org-402", type: "paymentRequired" },
      {
        event: {
          method: "GET",
          phase: "start",
          requestId: 4,
          url: "https://api.example.test/pull",
        },
        type: "httpMetric",
      },
      {
        event: {
          method: "POST",
          outcome: "succeeded",
          phase: "finish",
          requestId: 5,
          serverTiming: "db;dur=4",
          status: 200,
          url: "https://api.example.test/push",
        },
        type: "httpMetric",
      },
      { message: "sync failed", type: "syncError" },
      { message: "trace detail", type: "syncTrace" },
    ]);
  });

  test("returns empty array for malformed or non-object payloads", () => {
    expect(parseNativeSyncPushPayload("not-json")).toEqual([]);
    expect(parseNativeSyncPushPayload("[]")).toEqual([]);
    expect(parseNativeSyncPushPayload('{"events":"bad"}')).toEqual([]);
  });
});
