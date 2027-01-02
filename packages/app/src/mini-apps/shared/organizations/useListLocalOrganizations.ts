import type { LocalOrganizationSummary } from "@tearleads/client-sdk";
import { listEngineLocalOrganizations } from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";

/**
 * Lists the organizations that this device knows: none until the identity has
 * an engine. The callback changes with the engine, so an effect that depends on
 * it lists them again.
 */
export function useListLocalOrganizations(): () => Promise<
  LocalOrganizationSummary[]
> {
  const engineClient = useIdentityEngineClient();
  return useCallback(
    async () =>
      engineClient ? listEngineLocalOrganizations(engineClient) : [],
    [engineClient],
  );
}
