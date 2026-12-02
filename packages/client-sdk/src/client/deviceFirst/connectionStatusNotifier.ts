import type { InternalRuntime } from "../runtime/workflowRuntime";

/**
 * Fans the public runtime's change notifications, and the host's own runtime
 * pushes through `notify`, out to a scope's listeners: its reconciler and its
 * document indexes.
 */
export function createConnectionStatusNotifier(
  runtimeService: InternalRuntime,
) {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber failures.
      }
    }
  };
  return {
    notify,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    unsubscribeRuntime: runtimeService.publicRuntime.subscribe(notify),
  };
}
