import {
  createUnavailablePurchases,
  type PurchasesCapability,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useRef,
} from "react";
import { useOptionalAppCapabilities } from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";

const PurchasesContext = createContext<PurchasesCapability | null>(null);

/**
 * Standalone provider kept for tests mounting `PurchasesProvider` outside
 * `AppRuntimeProvider` (which provides purchases through
 * `AppCapabilitiesProvider`).
 */
export function PurchasesProvider({ children }: PropsWithChildren) {
  const { createPurchases } = useAppHostConfig();
  const purchasesRef = useRef<PurchasesCapability | null>(null);
  if (!purchasesRef.current) {
    purchasesRef.current = createPurchases
      ? createPurchases()
      : createUnavailablePurchases();
  }
  return (
    <PurchasesContext.Provider value={purchasesRef.current}>
      {children}
    </PurchasesContext.Provider>
  );
}

export function useOptionalPurchases(): PurchasesCapability | null {
  const standalone = useContext(PurchasesContext);
  const capabilities = useOptionalAppCapabilities();
  return standalone ?? capabilities?.purchases ?? null;
}

export function usePurchases(): PurchasesCapability {
  const context = useOptionalPurchases();
  if (!context) {
    throw new Error("usePurchases must be used within a PurchasesProvider.");
  }
  return context;
}
