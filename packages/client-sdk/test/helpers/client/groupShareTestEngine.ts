import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { ContainerContentsStoreRuntime } from "../../../src/client";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../../src/engine";

export const ORG_ID = "11111111-2222-4333-8444-555555555555";
export const FOLDER_ID = "folder-1";
export const GROUP_ID = "group-1";
export const API_BASE_URL = "https://api.tearleads.test/v1/extra";
export const CANONICAL_ORIGIN = "https://api.tearleads.test";

async function makeAuthorRuntime() {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  return {
    auth: {
      isAuthenticated: true,
      organizationId: ORG_ID,
      rootContainerId: "root-1",
      userId: "user-alice",
    },
    crypto: {
      encapsulationKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
  } satisfies Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}

export const AUTHOR_RUNTIME = await makeAuthorRuntime();

function makeSyncStatus(
  lastWorkflowResult: EngineWasmSyncStatus["lastWorkflowResult"],
  pendingHttpRequestId: number | null,
): EngineWasmSyncStatus {
  return {
    activeForegroundWorkflowIds: [],
    activeHttpRequestIds: [],
    authenticated: true,
    effects: [],
    lastWorkflowResult,
    lifecycle: "active",
    pendingHttpRequestId,
  } as unknown as EngineWasmSyncStatus;
}

type SyncStatus = ReturnType<typeof makeSyncStatus>;

type WorkflowInput = Readonly<Record<string, unknown>> & {
  readonly operation: string;
};

/** What the engine answers to one run. */
export type GroupShareAnswer =
  | { readonly data: Readonly<Record<string, unknown>> }
  | { readonly error: string };

/** An engine that gives `answers`, one after the other, to shares with a group. */
export function createGroupShareEngine(
  answers: ReadonlyArray<GroupShareAnswer>,
  options: { readonly savedChange?: "recovered" | "unanswered" } = {},
) {
  const inputs: WorkflowInput[] = [];
  const listeners = new Set<(status: SyncStatus) => void>();
  const isShare = ({ operation }: WorkflowInput) => operation === "setGrant";

  const answerTo = (input: WorkflowInput) => {
    if (input.operation === "policyJournalRecover") {
      return options.savedChange === "recovered"
        ? { data: { outcome: "recovered" } }
        : { error: "offline" };
    }
    if (!isShare(input)) return { data: {} };
    const answer = answers[inputs.filter(isShare).length - 1];
    if (!answer) throw new Error("The engine was asked once too often");
    return answer;
  };

  const client = {
    async dispatch(
      command: EngineClientCommand,
    ): Promise<EngineClientCommandResult> {
      switch (command.method) {
        case "getDeviceEnrollment":
          return { enrollment: null, kind: "deviceEnrollment" };
        case "getPolicyJournalStatus":
          return {
            kind: "policyJournalStatus",
            status: { status: options.savedChange ? "pending" : "empty" },
          } as unknown as EngineClientCommandResult;
        case "syncInstallCredentials":
          return { kind: "syncStatus", status: makeSyncStatus(null, null) };
        case "remoteOrgWorkflow": {
          inputs.push({ ...command.input });
          const answer = answerTo({ ...command.input });
          const requestId = 100 + inputs.length;
          const result = {
            kind: "remoteOrgWorkflow",
            ok: "data" in answer,
            operation: command.input.operation,
            requestId,
            ...answer,
          } as unknown as SyncStatus["lastWorkflowResult"];
          queueMicrotask(() => {
            for (const tell of listeners) tell(makeSyncStatus(result, null));
          });
          return {
            kind: "syncStatus",
            status: makeSyncStatus(null, requestId),
          };
        }
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    },
    onSyncStatus(listener: (status: SyncStatus) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as EngineClient;

  return {
    client,
    operations: () => inputs.map(({ operation }) => operation),
    shares: () => inputs.filter(isShare),
  };
}
