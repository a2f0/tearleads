import type { EngineClient } from "@tearleads/client-sdk";
import { bindEngineKeyRotation } from "@tearleads/client-sdk/engine-workflows";
import { useEffect } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";

/** Asks the engine to look at shared organizations after a device is removed. */
export function useEngineKeyRotation(
  activeEngineClient: EngineClient | null,
): void {
  const tearleads = useTearleads();
  useEffect(
    () =>
      activeEngineClient
        ? bindEngineKeyRotation(activeEngineClient, tearleads)
        : undefined,
    [activeEngineClient, tearleads],
  );
}
