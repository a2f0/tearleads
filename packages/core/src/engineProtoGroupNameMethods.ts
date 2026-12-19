import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  encodeCallerUnwrapKeys,
  zeroizeBuffers,
} from "./engineProtoSyncMappers";
import type {
  EngineOpenGroupNameInput,
  EngineWorkflowMethods,
} from "./engineWorkflowTypes";
import type { AsyncifyMethods } from "./transport";

export type GroupNameMethodKey = "openGroupName";
type GroupNameMethods = Pick<EngineWorkflowMethods, GroupNameMethodKey>;

/** The caller wipes `secrets` once the request is sent. */
function buildOpenGroupNameRequest(
  { callerKeys, projection, ...group }: EngineOpenGroupNameInput,
  secrets: Uint8Array[],
) {
  const encodedKeys = encodeCallerUnwrapKeys(callerKeys, secrets);
  return {
    ...group,
    ...(encodedKeys !== undefined ? { callerKeys: encodedKeys } : {}),
    ...(projection ? { projectionJson: JSON.stringify(projection) } : {}),
  };
}

export function createGroupNameMethods(
  clients: Pick<EngineProtoClients, "sync">,
): GroupNameMethods {
  return {
    openGroupName(input) {
      const secrets: Uint8Array[] = [];
      try {
        const request = buildOpenGroupNameRequest(input, secrets);
        return { name: clients.sync.openGroupName(request).name };
      } finally {
        zeroizeBuffers(secrets);
      }
    },
  };
}

export function createAsyncGroupNameMethods(
  clients: Pick<AsyncEngineProtoClients, "sync">,
): AsyncifyMethods<GroupNameMethods> {
  return {
    async openGroupName(input) {
      const secrets: Uint8Array[] = [];
      try {
        const request = buildOpenGroupNameRequest(input, secrets);
        return { name: (await clients.sync.openGroupName(request)).name };
      } finally {
        zeroizeBuffers(secrets);
      }
    },
  };
}
