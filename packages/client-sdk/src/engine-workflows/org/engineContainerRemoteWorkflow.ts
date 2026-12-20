import type {
  EngineDeleteContainerResult,
  EnginePurgeContainerResult,
  EnginePurgeDocumentResult,
  EngineRemoteContainerMutationInput,
  EngineWasmContainerProjectionItem,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import {
  type EngineRemoteWorkflowOptions,
  remoteWorkflowFailure,
  runSyncRead,
  runTypedRemoteWorkflow,
  runWithPolicy,
} from "../engineRemoteWorkflow";
import { dispatchWorkflow } from "../engineWorkflowDispatch";

type ContainerDeletePurgeWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

export type ContainerDeletePurgeOperation =
  | "deleteContainer"
  | "emptyTrash"
  | "purgeContainer"
  | "purgeDocument";

export function runEngineRemoteContainerMutation(
  client: EngineClient,
  input: EngineRemoteContainerMutationInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteContainerMutation",
    { input, method: "remoteContainerMutation" },
    input.operation,
    input.claimToken,
    options,
  );
}

export async function runEngineSyncQueryContainerProjections(
  client: EngineClient,
  containerIds: ReadonlyArray<string>,
  includeMetadataDocument = false,
  options?: EngineRemoteWorkflowOptions & {
    readonly bypassCache?: boolean | undefined;
  },
): Promise<ReadonlyArray<EngineWasmContainerProjectionItem>> {
  const command = {
    ...(options?.bypassCache !== undefined
      ? { bypassCache: options.bypassCache }
      : {}),
    containerIds,
    includeMetadataDocument,
    method: "syncQueryContainerProjections",
  } as const;
  return (
    await runSyncRead(client, "containerProjectionsQuery", command, options)
  ).results;
}

/** Deletes a folder, or what is in the Trash, for good. */
export type ContainerPurgeCommand = {
  /** What the last run of the same deletion did not reach. */
  readonly continuation?: string;
} & (
  | { readonly containerId: string; readonly method: "purgeContainer" }
  | { readonly method: "emptyTrash"; readonly trashContainerId: string }
);

type DeletePurgeCommand =
  | {
      readonly containerId: string;
      readonly method: "deleteContainer";
      readonly requiredAncestorId?: string;
    }
  | ContainerPurgeCommand
  | {
      readonly documentId?: string;
      readonly localId: string;
      readonly method: "purgeDocument";
    };

export type LocalDeletePurgeResult =
  | Extract<EngineDeleteContainerResult, { readonly mode: "local" }>
  | Extract<EnginePurgeContainerResult, { readonly mode: "local" }>
  | Extract<EnginePurgeDocumentResult, { readonly mode: "local" }>;

type DeletePurgeOutcome =
  | { readonly mode: "local"; readonly result: LocalDeletePurgeResult }
  | {
      readonly data: Readonly<Record<string, unknown>>;
      readonly mode: "remote";
    };

function isDeletePurgeOf(operation: ContainerDeletePurgeOperation) {
  return (
    workflow: EngineWasmSyncWorkflowResult,
    expectedId: number | null,
  ): workflow is ContainerDeletePurgeWorkflowResult =>
    workflow.kind === "containerDeletePurge" &&
    workflow.operation === operation &&
    (expectedId === null || workflow.requestId === expectedId);
}

interface DeletePurgeOptions extends EngineRemoteWorkflowOptions {
  readonly stopBeforeStart?: AbortSignal | undefined;
}

export function runEngineContainerDeletePurge(
  client: EngineClient,
  command: DeletePurgeCommand,
  operation: ContainerDeletePurgeOperation,
  options?: DeletePurgeOptions,
): Promise<DeletePurgeOutcome> {
  return runWithPolicy(
    client,
    command,
    async () => {
      const outcome = await dispatchWorkflow<
        ContainerDeletePurgeWorkflowResult,
        LocalDeletePurgeResult
      >({
        client,
        command,
        match: isDeletePurgeOf(operation),
        operationLabel: `containerDeletePurge:${operation}`,
        readStart: (response) => {
          if (
            response.kind !== "containerDeleted" &&
            response.kind !== "containerPurged" &&
            response.kind !== "documentPurged"
          ) {
            return null;
          }
          return response.result.mode === "local"
            ? { kind: "local", value: response.result }
            : { kind: "started", status: response.result.syncStatus };
        },
        signal: options?.signal,
        stopBeforeStart: options?.stopBeforeStart,
        timeoutMs: options?.timeoutMs,
      });
      if (outcome.kind === "local") {
        return { mode: "local", result: outcome.value };
      }
      const { result } = outcome;
      if (!result.ok) {
        throw remoteWorkflowFailure(result, operation);
      }
      return { data: result.data, mode: "remote" };
    },
    options?.signal,
  );
}

export { runEngineRefreshRootLane } from "./engineRootRefreshWorkflow";
