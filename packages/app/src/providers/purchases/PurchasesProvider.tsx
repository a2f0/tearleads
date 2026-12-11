import {
  createUnavailablePurchases,
  type PurchasesCapability,
} from "@tearleads/client-sdk";
import { createContext, type PropsWithChildren, useContext } from "react";
import {
  useOncePerMount,
  useOptionalStaticAppCapabilities,
} from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";

const PurchasesContext = createContext<PurchasesCapability | null>(null);

/**
 * Standalone provider kept for tests mounting `PurchasesProvider` outside
 * `AppRuntimeProvider` (which provides purchases through
 * `AppCapabilitiesProvider`).
 */
export function PurchasesProvider({ children }: PropsWithChildren) {
  const { createPurchases } = useAppHostConfig();
  const purchases = useOncePerMount<PurchasesCapability>(() =>
    createPurchases ? createPurchases() : createUnavailablePurchases(),
  );
  return (
    <PurchasesContext.Provider value={purchases}>
      {children}
    </PurchasesContext.Provider>
  );
}

export function useOptionalPurchases(): PurchasesCapability | null {
  const standalone = useContext(PurchasesContext);
  const capabilities = useOptionalStaticAppCapabilities();
  return standalone ?? capabilities?.purchases ?? null;
}

export function usePurchases(): PurchasesCapability {
  const context = useOptionalPurchases();
  if (!context) {
    throw new Error("usePurchases must be used within a PurchasesProvider.");
  }
  return context;
}
