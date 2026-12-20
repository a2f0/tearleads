import {
  type EngineUnsavedDocuments,
  readEngineUnsavedDocuments,
  subscribeEngineUnsavedDocuments,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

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
  return useTearleadsExternalValue(subscribe, () =>
    readEngineUnsavedDocuments(engineClient),
  );
}
