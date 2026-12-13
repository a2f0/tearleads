import type { Tearleads } from "@tearleads/client-sdk";
import { useMemo } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useOptionalEngineHost } from "./EngineProvider";
import { createEngineRootAdmin } from "./engineRootAdmin";

/**
 * Returns the platform-operator `Root` API client backed by the Rust engine's
 * `remoteRootAdmin` workflow when `EngineProvider` has an open client, or the
 * legacy `tearleads.root` facade otherwise.
 */
export function useRootAdminClient(): Tearleads["root"] {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  return useMemo(
    () =>
      engineClient
        ? createEngineRootAdmin(engineClient, tearleads)
        : tearleads.root,
    [engineClient, tearleads],
  );
}
