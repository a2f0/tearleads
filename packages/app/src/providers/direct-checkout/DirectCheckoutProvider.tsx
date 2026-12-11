import {
  createUnavailableDirectCheckout,
  type DirectCheckoutCapability,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useRef,
} from "react";
import { useOptionalAppCapabilities } from "../host/AppCapabilitiesProvider";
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
  const checkoutRef = useRef<DirectCheckoutCapability | null>(null);
  if (!checkoutRef.current) {
    checkoutRef.current = createDirectCheckout
      ? createDirectCheckout()
      : createUnavailableDirectCheckout();
  }
  return (
    <DirectCheckoutContext.Provider value={checkoutRef.current}>
      {children}
    </DirectCheckoutContext.Provider>
  );
}

export function useDirectCheckout(): DirectCheckoutCapability {
  const standalone = useContext(DirectCheckoutContext);
  const capabilities = useOptionalAppCapabilities();
  const context = standalone ?? capabilities?.directCheckout ?? null;
  if (!context) {
    throw new Error(
      "useDirectCheckout must be used within a DirectCheckoutProvider.",
    );
  }
  return context;
}
