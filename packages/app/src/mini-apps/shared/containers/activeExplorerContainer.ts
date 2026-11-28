import { useTearleadsExternalValue } from "../../../providers/sdk/useTearleadsSubscription";

// Tracks the folder currently focused in Explorer so peer mini-apps (such as
// Search) can default to "Current folder" without coupling directly to Explorer
// internals or requiring an explicit bus message on every open.
let activeExplorerContainerId: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveExplorerContainerId(): string | null {
  return activeExplorerContainerId;
}

export function setActiveExplorerContainerId(containerId: string | null): void {
  if (activeExplorerContainerId === containerId) {
    return;
  }
  activeExplorerContainerId = containerId;
  for (const listener of listeners) {
    listener();
  }
}

export function useActiveExplorerContainerId(): string | null {
  return useTearleadsExternalValue(subscribe, getActiveExplorerContainerId);
}
