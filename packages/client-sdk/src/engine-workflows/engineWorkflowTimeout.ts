/**
 * The page stopped waiting for a workflow that the engine had started. The engine
 * goes on with it, so whatever it sends may still take effect.
 */
export class WorkflowTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Remote workflow '${operation}' timed out after ${timeoutMs}ms.`);
    this.name = "WorkflowTimeoutError";
  }
}
