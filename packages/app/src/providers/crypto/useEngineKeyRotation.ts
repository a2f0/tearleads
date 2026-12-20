import type { EngineClient } from "@tearleads/client-sdk";
import { bindEngineKeyRotation } from "@tearleads/client-sdk/engine-workflows";
import { useEffect } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";

/** Rotates the keys of groups that a removed device could still open. */
export function useEngineKeyRotation(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  const tearleads = useTearleads();
  useEffect(
    () =>
      activeEngineClient
        ? bindEngineKeyRotation(activeEngineClient, tearleads, { apiBaseUrl })
        : undefined,
    [activeEngineClient, apiBaseUrl, tearleads],
  );
}
