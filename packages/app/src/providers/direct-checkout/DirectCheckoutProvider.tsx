import {
  createUnavailableDirectCheckout,
  type DirectCheckoutCapability,
} from "@tearleads/client-sdk";
import { createContext, type PropsWithChildren, useContext } from "react";
import {
  useOncePerMount,
  useOptionalStaticAppCapabilities,
} from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";

const DirectCheckoutContext = createContext<DirectCheckoutCapability | null>(
  null,
);

/**
 * Standalone provider kept for tests mounting `DirectCheckoutProvider` outside
 * `AppRuntimeProvider` (which provides direct checkout through
 * `AppCapabilitiesProvider`).
 */
export function DirectCheckoutProvider({ children }: PropsWithChildren) {
  const { createDirectCheckout } = useAppHostConfig();
  const checkout = useOncePerMount<DirectCheckoutCapability>(() =>
    createDirectCheckout
      ? createDirectCheckout()
      : createUnavailableDirectCheckout(),
  );
  return (
    <DirectCheckoutContext.Provider value={checkout}>
      {children}
    </DirectCheckoutContext.Provider>
  );
}

export function useDirectCheckout(): DirectCheckoutCapability {
  const standalone = useContext(DirectCheckoutContext);
  const capabilities = useOptionalStaticAppCapabilities();
  const context = standalone ?? capabilities?.directCheckout ?? null;
  if (!context) {
    throw new Error(
      "useDirectCheckout must be used within a DirectCheckoutProvider.",
    );
  }
  return context;
}
