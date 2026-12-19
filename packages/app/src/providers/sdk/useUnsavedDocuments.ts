import {
  type EngineUnsavedDocuments,
  readEngineUnsavedDocuments,
  subscribeEngineUnsavedDocuments,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useSyncExternalStore } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";

/** Whether an open document holds changes that are not stored on this device. */
export function useUnsavedDocuments(): EngineUnsavedDocuments {
  const engineClient = useIdentityEngineClient();
  const subscribe = useCallback(
    (listener: () => void) =>
      engineClient
        ? subscribeEngineUnsavedDocuments(engineClient, listener)
        : () => undefined,
    [engineClient],
  );
  return useSyncExternalStore(subscribe, () =>
    readEngineUnsavedDocuments(engineClient),
  );
}
