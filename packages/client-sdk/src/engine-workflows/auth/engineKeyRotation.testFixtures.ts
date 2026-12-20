import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
} from "../../engine";

export const CONNECTED = {
  authenticated: true,
  lifecycle: "active",
  organizationMemberships: [],
  organizationMembershipsRevision: "r1",
  pendingAttachmentSyncs: [],
  pendingDocumentSyncs: [],
  pendingHttpRequestId: null,
  realtimeState: "acknowledged",
} as unknown as EngineWasmSyncStatus;

/** What becomes of a removal's answer. */
type Removal = "answered" | "hanging" | "lost" | "refused";

/** How a workflow ends, or null while the server says nothing. */
function endOfWorkflow(
  operation: string,
  isRefused: boolean,
  local: { readonly removal: Removal; readonly rotationStatus: string },
) {
  if (isRefused) return { error: "conflict", ok: false, status: 409 };
  if (operation !== "removeDevice" || local.removal === "answered")
    return { data: { status: local.rotationStatus }, ok: true };
  if (local.removal === "hanging") return null;
  return {
    error: "unavailable",
    ok: false,
    serverMayHaveCommitted: local.removal === "lost",
    status: 503,
  };
}

/** An engine that answers from `local` and records what it is asked to send. */
export function createEngine() {
  const statusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const sent: Array<{
    readonly operation: string;
    readonly organizationId?: unknown;
  }> = [];
  const local = {
    keyEpochCount: 1,
    keyRotationMarked: false,
    read: Promise.resolve(),
    removal: "answered" as Removal,
    rotationStatus: "rotated",
  };
  let reads = 0;
  let refusals = 0;
  let status = CONNECTED;
  let nextId = 1;
  const answer = (command: EngineClientCommand) => {
    switch (command.method) {
      case "getDeviceEnrollment":
        return {
          enrollment: {
            keyEpochCount: local.keyEpochCount,
            keyRotationMarked: local.keyRotationMarked,
            status: "enrolled",
          },
          kind: "deviceEnrollment",
        };
      case "syncStatus":
        return { kind: "syncStatus", status };
      case "remoteAuthWorkflow":
      case "remoteOrgWorkflow": {
        const { input } = command;
        sent.push({ ...input });
        const refused =
          input.operation === "flushPersonalOrgRotation" && refusals > 0;
        if (refused) refusals -= 1;
        const end = endOfWorkflow(input.operation, refused, local);
        const lastWorkflowResult = end && {
          kind: command.method,
          operation: input.operation,
          requestId: nextId++,
          ...end,
        };
        return {
          kind: "syncStatus",
          status: { ...status, effects: [], lastWorkflowResult },
        };
      }
      default:
        throw new Error(`unexpected command: ${command.method}`);
    }
  };
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "getDeviceEnrollment") {
        reads += 1;
        await local.read;
      }
      return answer(command);
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    client,
    emit(next: EngineWasmSyncStatus) {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    listeners: () => statusListeners.size,
    local,
    /** How often a check has asked for this install's own keys. */
    reads: () => reads,
    refuseNext(count: number) {
      refusals = count;
    },
    /** The organizations that a rotation was asked for, in order. */
    rotations: () =>
      sent
        .filter((input) => input.operation === "flushPersonalOrgRotation")
        .map((input) => input.organizationId),
    sent,
  };
}
