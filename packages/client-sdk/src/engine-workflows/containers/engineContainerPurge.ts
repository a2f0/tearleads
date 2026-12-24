import type { PurgeOptions } from "../../stores/container-contents/types";
import { WorkflowNotStartedError } from "../engineRemoteWorkflowError";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import {
  type ContainerPurgeCommand,
  type LocalDeletePurgeResult,
  runEngineContainerDeletePurge,
} from "../org/engineContainerRemoteWorkflow";
import type { EngineContainerOpsContext } from "./engineSystemContainerOps";

/** What one run of the engine did with the items that the user selected. */
interface PurgeRun {
  readonly deleted: number;
  readonly kept: number;
  /** Items that the run had no requests left for, and how to go on with them. */
  readonly left: {
    readonly continuation: string;
    readonly count: number;
  } | null;
}

function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return typeof value === "number" ? value : 0;
}

function readPurgeRun(data: Readonly<Record<string, unknown>>): PurgeRun {
  const {
    continuation,
    deletedContainerIds,
    keptContainerIds,
    keptDocumentCount,
    notReachedCount,
    purgedDocumentCount,
    unlinkedDocumentCount,
  } = data;
  return {
    deleted:
      countOf(purgedDocumentCount) +
      countOf(unlinkedDocumentCount) +
      countOf(deletedContainerIds),
    kept: countOf(keptDocumentCount) + countOf(keptContainerIds),
    left:
      typeof continuation === "string"
        ? { continuation, count: countOf(notReachedCount) }
        : null,
  };
}

/** Whether a deletion that needed no server did what the user asked for. */
function wasPurgedLocally(
  command: ContainerPurgeCommand,
  result: LocalDeletePurgeResult,
): boolean {
  if ("deleted" in result) return result.deleted;
  return (
    command.method === "emptyTrash" ||
    result.deletedContainerIds.includes(result.rootContainerId)
  );
}

/**
 * Deletes everything that the user confirmed, and resolves to whether nothing
 * was kept. One run of the engine has too few requests for a large folder, so
 * this goes on with what a run did not reach. Every item is tried once: what was
 * kept is not tried again, and what was moved in since is not part of it.
 *
 * A run that has started cannot be undone, so `signal` lets it finish. One that
 * still waits for its turn does not start.
 */
export async function runEngineContainerPurge(
  ctx: Pick<EngineContainerOpsContext, "client" | "refreshLocalContainers">,
  command: ContainerPurgeCommand,
  options?: PurgeOptions,
): Promise<boolean> {
  let kept = 0;
  let total: number | null = null;
  let left: PurgeRun["left"] = null;
  while (!options?.signal?.aborted) {
    const outcome = await runEngineContainerDeletePurge(
      ctx.client,
      left ? { ...command, continuation: left.continuation } : command,
      command.method,
      { mayStart: () => !options?.signal?.aborted },
    ).catch((error: unknown) => {
      if (error instanceof WorkflowNotStartedError) return null;
      if (error instanceof WorkflowTimeoutError) options?.onUnanswered?.();
      throw error;
    });
    if (!outcome) return false;
    await ctx.refreshLocalContainers();
    if (outcome.mode === "local") {
      return wasPurgedLocally(command, outcome.result);
    }
    const run = readPurgeRun(outcome.data);
    const notReached = run.left?.count ?? 0;
    kept += run.kept;
    total ??= run.deleted + run.kept + notReached;
    options?.onProgress?.({
      completedCount: total - kept - notReached,
      failedCount: kept,
      totalCount: total,
    });
    if (!run.left) return kept === 0;
    // An engine that gets no further must not be asked forever. The count alone
    // does not tell: one document can take several runs to leave its folders.
    if (run.left.continuation === left?.continuation) return false;
    left = run.left;
  }
  return false;
}
