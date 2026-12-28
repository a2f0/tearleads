import type {
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineClientCommand } from "../engine";

/** The commands that start a request. */
const WORKFLOW_METHODS: ReadonlySet<string> = new Set([
  "emptyTrash",
  "remoteAuthWorkflow",
  "remoteContainerMutation",
  "remoteOrgWorkflow",
]);

/** The workflows in flight, by request ID. */
type ActiveWorkflows = ReadonlyMap<number, string>;

function fakeStatus(
  active: ActiveWorkflows,
  parts: Partial<EngineWasmSyncStatus>,
): EngineWasmSyncStatus {
  return {
    activeForegroundWorkflowIds: [...active.keys()],
    activeHttpRequestIds: [...active.keys()],
    authenticated: true,
    effects: [],
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingHttpRequestId: null,
    ...parts,
  } as unknown as EngineWasmSyncStatus;
}

/**
 * A fake engine for tests of how workflows are dispatched. An auth workflow, a
 * container operation or emptying the Trash starts a request, unless `refuses`
 * gives an error for it, and stays in flight until the test ends it. Any other
 * command is answered with the status alone. `describe` supplies the parts of
 * every status that a test is about.
 */
export function fakeWorkflowEngine(options: {
  readonly describe: (active: ActiveWorkflows) => Partial<EngineWasmSyncStatus>;
  readonly refuses?: (
    operation: string,
    active: ActiveWorkflows,
  ) => Error | null;
}) {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const restartListeners = new Set<() => void>();
  const dispatched: string[] = [];
  const active = new Map<number, string>();
  let nextId = 1;
  // A finished sign-in's token stays in the engine until it is claimed.
  let heldToken: string | null = null;

  const status = (extra: Partial<EngineWasmSyncStatus> = {}) =>
    fakeStatus(active, { ...options.describe(active), ...extra });
  const emit = (extra: Partial<EngineWasmSyncStatus> = {}) => {
    const next = status(extra);
    for (const listener of [...listeners]) listener(next);
  };

  const client = {
    dispatch(command: EngineClientCommand) {
      if (command.method === "takeRemoteWorkflowResult") {
        const result = {
          data: { token: heldToken },
          found: heldToken !== null,
        };
        heldToken = null;
        return Promise.resolve({ kind: "remoteWorkflowResult", result });
      }
      const operation =
        command.method === "remoteAuthWorkflow" ||
        command.method === "remoteContainerMutation" ||
        command.method === "remoteOrgWorkflow"
          ? command.input.operation
          : command.method;
      dispatched.push(operation);
      if (!WORKFLOW_METHODS.has(command.method)) {
        return Promise.resolve({ kind: "syncStatus", status: status() });
      }
      const refusal = options.refuses?.(operation, active);
      if (refusal) return Promise.reject(refusal);
      const requestId = nextId++;
      active.set(requestId, operation);
      const effects = [{ requestId, type: "sendHttp" }];
      const started = status({
        effects,
      } as unknown as Partial<EngineWasmSyncStatus>);
      return Promise.resolve(
        command.method === "emptyTrash"
          ? { kind: "containerPurged", result: { syncStatus: started } }
          : { kind: "syncStatus", status: started },
      );
    },
    onEngineRestart(listener: () => void) {
      restartListeners.add(listener);
      return () => restartListeners.delete(listener);
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as EngineClient;

  return {
    /** Drops every workflow in flight without a result. */
    cancelAll() {
      active.clear();
    },
    client,
    /** Each command's operation, or its method, in the order it arrived. */
    dispatched,
    /** Sends a status to every listener. */
    emit,
    /** Ends the workflow of `operation` in flight with `result`. */
    end(operation: string, result: Readonly<Record<string, unknown>>) {
      for (const [requestId, name] of active) {
        if (name !== operation) continue;
        active.delete(requestId);
        const lastWorkflowResult = {
          operation,
          requestId,
          ...result,
        } as unknown as EngineWasmSyncWorkflowResult;
        emit({ lastWorkflowResult });
        return;
      }
      throw new Error(`no ${operation} in flight`);
    },
    /** Puts a new engine in its place, which knows of no workflow. */
    replace() {
      active.clear();
      nextId = 1;
      for (const listener of [...restartListeners]) listener();
    },
    /** Sets the token the engine holds for its next claimant. */
    holdToken(token: string | null) {
      heldToken = token;
    },
  };
}
