import type { EngineClient } from "@tearleads/client-sdk";
import { bindEngineSessionRoot } from "@tearleads/client-sdk/engine-workflows";
import { useEffect } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";

/** Keeps the session on the root folder that the engine has verified. */
export function useEngineSessionRoot(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  const tearleads = useTearleads();
  useEffect(
    () =>
      activeEngineClient
        ? bindEngineSessionRoot(activeEngineClient, tearleads, { apiBaseUrl })
        : undefined,
    [activeEngineClient, apiBaseUrl, tearleads],
  );
}
