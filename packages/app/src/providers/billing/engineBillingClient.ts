import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  type EngineBillingSessionContext,
  loadEngineBilling,
  startEngineTrial,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { requireEngineClient } from "../engine/requireEngineClient";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import type { BillingClient } from "./billingProviderState";

/** Billing of one organization, as the identity's engine reads it: nothing without one. */
export function createEngineBillingClient(input: {
  readonly engineClient: EngineClient | null;
  readonly network: Tearleads["network"];
  readonly organizationId: string | null;
  readonly session?: EngineBillingSessionContext | undefined;
}): BillingClient {
  const { engineClient, network, organizationId, session } = input;
  const request = (ask: typeof loadEngineBilling) => async () =>
    engineClient && organizationId
      ? ask(engineClient, organizationId, session)
      : null;
  return {
    loadBilling: request(loadEngineBilling),
    network,
    startTrial: request(startEngineTrial),
  };
}

/** Reads the billing of any organization from the identity's engine. */
export function useLoadOrganizationBilling() {
  const engineClient = useIdentityEngineClient();
  return useCallback(
    async (organizationId: string) =>
      loadEngineBilling(requireEngineClient(engineClient), organizationId),
    [engineClient],
  );
}
