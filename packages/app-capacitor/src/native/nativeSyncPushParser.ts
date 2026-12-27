import type { NativeSyncPushEvent } from "@tearleads/client-sdk";

type NativeHttpMetricEvent = Extract<
  NativeSyncPushEvent,
  { readonly type: "httpMetric" }
>["event"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(
  obj: Record<string, unknown>,
  key: string,
): string | null {
  const value = Reflect.get(obj, key);
  return typeof value === "string" ? value : null;
}

function parseHttpMetricEvent(raw: unknown): NativeHttpMetricEvent | null {
  if (!isRecord(raw)) return null;
  const phase = readStringField(raw, "phase");
  const requestId = Reflect.get(raw, "requestId");
  const method = readStringField(raw, "method");
  const url = readStringField(raw, "url");
  if (
    typeof requestId !== "number" ||
    !Number.isFinite(requestId) ||
    method === null ||
    url === null
  ) {
    return null;
  }
  if (phase === "start") {
    return { method, phase: "start", requestId, url };
  }
  if (phase !== "finish") return null;
  const outcome = readStringField(raw, "outcome");
  if (
    outcome !== "succeeded" &&
    outcome !== "failed" &&
    outcome !== "cancelled"
  ) {
    return null;
  }
  const status = Reflect.get(raw, "status");
  const serverTiming = Reflect.get(raw, "serverTiming");
  if (
    (status !== undefined &&
      (typeof status !== "number" || !Number.isFinite(status))) ||
    (serverTiming !== undefined && typeof serverTiming !== "string")
  ) {
    return null;
  }
  return {
    method,
    outcome,
    phase: "finish",
    requestId,
    ...(serverTiming !== undefined ? { serverTiming } : {}),
    ...(status !== undefined ? { status } : {}),
    url,
  };
}

function parseSingleNativeSyncPushEvent(
  raw: unknown,
): NativeSyncPushEvent | null {
  if (!isRecord(raw)) return null;
  const type = readStringField(raw, "type");
  switch (type) {
    case "invalidateSlices": {
      const sliceKeys = Reflect.get(raw, "sliceKeys");
      if (
        !Array.isArray(sliceKeys) ||
        !sliceKeys.every((entry): entry is string => typeof entry === "string")
      ) {
        return null;
      }
      return { sliceKeys, type: "invalidateSlices" };
    }
    case "syncStatus": {
      const statusProtoBase64 = readStringField(raw, "statusProtoBase64");
      return statusProtoBase64 !== null
        ? { statusProtoBase64, type: "syncStatus" }
        : null;
    }
    case "paymentRequired": {
      const organizationId = readStringField(raw, "organizationId");
      return organizationId !== null
        ? { organizationId, type: "paymentRequired" }
        : null;
    }
    case "httpMetric": {
      const event = parseHttpMetricEvent(Reflect.get(raw, "event"));
      return event ? { event, type: "httpMetric" } : null;
    }
    case "syncError": {
      const message = readStringField(raw, "message");
      return message !== null ? { message, type: "syncError" } : null;
    }
    case "syncTrace": {
      const message = readStringField(raw, "message");
      return message !== null ? { message, type: "syncTrace" } : null;
    }
    default:
      return null;
  }
}

/**
 * Parses one UTF-8 JSON batch emitted by `tearleads_native_engine_poll_events`
 * (`{ closed, epoch, events: [...] }`) into validated {@link NativeSyncPushEvent}
 * items, ignoring malformed payloads or entries instead of crashing the bridge.
 */
export function parseNativeSyncPushPayload(
  payloadJson: string,
): NativeSyncPushEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const rawEvents = Reflect.get(parsed, "events");
  if (!Array.isArray(rawEvents)) return [];
  const out: NativeSyncPushEvent[] = [];
  for (const item of rawEvents) {
    const validated = parseSingleNativeSyncPushEvent(item);
    if (validated) {
      out.push(validated);
    }
  }
  return out;
}
