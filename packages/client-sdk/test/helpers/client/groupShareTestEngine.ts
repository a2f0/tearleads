import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../../src/engine";
import { makeSyncStatus } from "./signedGroupTestEngine";

export {
  API_BASE_URL,
  AUTHOR_RUNTIME,
  CANONICAL_ORIGIN,
  FOLDER_ID,
  GROUP_ID,
  ORG_ID,
} from "./signedGroupTestEngine";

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
