import { mock, spyOn } from "bun:test";
import type {
  DirectCheckoutCapability,
  DirectCheckoutSession,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import type { AppDiagnostics } from "../../../src/host/AppDiagnostics";
import { useDirectCheckoutFlow } from "../../../src/mini-apps/org-manager/billing/useDirectCheckout";
import { DirectCheckoutProvider } from "../../../src/providers/direct-checkout/DirectCheckoutProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LogProvider } from "../../../src/providers/logging/LogProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import { createHostConfigForTest } from "../testHostConfig";

// spyOn patches the shared module namespace; bun runs every test file in one
// process, so an unrestored spy would hand OTHER suites a stub Tearleads
// client (and fail them on a missing store). Restore after each test.
const spies: { mockRestore: () => void }[] = [];
export function restoreDirectCheckoutSpies() {
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
  cleanup();
}
export const OPTION = {
  tierId: "solo" as const,
  seatLimit: 1,
  priceId: "price_1",
  productName: "Sync",
  currency: "usd",
  unitAmount: 99,
  interval: "month",
  intervalCount: 1,
};
export type MountInput = Parameters<DirectCheckoutCapability["mount"]>[0];

export function stubTearleads(overrides?: {
  createStripeCheckout?: () => Promise<unknown>;
  createStripeCheckoutSession?: (
    priceId: string,
    returnUrl: string,
    organizationId?: string,
  ) => Promise<unknown>;
  loadStripeCheckoutOptions?: () => Promise<unknown>;
}) {
  const organizations = {
    loadStripeCheckoutOptions: mock(
      overrides?.loadStripeCheckoutOptions ??
        (() => Promise.resolve({ options: [OPTION] })),
    ),
    createStripeCheckout:
      overrides?.createStripeCheckout ??
      mock(() =>
        Promise.resolve({ subscriptionId: "sub_1", clientSecret: "pi_secret" }),
      ),
    createStripeCheckoutSession: mock(
      overrides?.createStripeCheckoutSession ??
        (() => Promise.resolve({ url: null })),
    ),
  };
  spies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations,
    } as never),
  );
  return organizations;
}

/**
 * A capability whose form reports itself ready inside `mount`, before the
 * session resolves, unless `formReady` is false; a test then drives
 * `onReady`/`onLoadError` through `mounted`. The first `failMounts` mounts
 * reject with `mountError`, as a provider that cannot load would. By default
 * the session's Pay starts the payment and succeeds.
 */
export function capabilityWith(
  session: Partial<DirectCheckoutSession>,
  {
    failMounts = 0,
    formReady = true,
    mountError = new Error("The payment form could not be loaded."),
  }: {
    readonly failMounts?: number;
    readonly formReady?: boolean;
    readonly mountError?: Error;
  } = {},
): {
  capability: DirectCheckoutCapability;
  mounted: MountInput[];
  /** Every price an open form was switched to, in order. */
  prices: MountInput["price"][];
} {
  const mounted: MountInput[] = [];
  const prices: MountInput["price"][] = [];
  const capability: DirectCheckoutCapability = {
    isAvailable: true,
    mount: mock((input: MountInput) => {
      mounted.push(input);
      if (mounted.length <= failMounts) {
        return Promise.reject(mountError);
      }
      if (formReady) {
        input.onReady();
      }
      return Promise.resolve({
        confirm:
          session.confirm ??
          (async (startPayment: () => Promise<string>) => {
            await startPayment();
            return { kind: "succeeded" };
          }),
        updatePrice: (price) => {
          prices.push(price);
        },
        unmount: session.unmount ?? (() => undefined),
      } satisfies DirectCheckoutSession);
    }) as DirectCheckoutCapability["mount"],
  };
  return { capability, mounted, prices };
}

/**
 * A diagnostics fake that records every captured error, so a test can prove
 * the flow hands the ORIGINAL Error to the adapter (the only path to Sentry).
 */
export function createCapturingDiagnostics() {
  const captured: unknown[] = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => undefined,
    captureError: (error) => {
      captured.push(error);
    },
  };
  return { captured, diagnostics };
}

export function renderFlow(
  capability: DirectCheckoutCapability,
  onActivated: () => void = () => undefined,
  organizationId = "org-1",
  diagnostics?: AppDiagnostics,
) {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost",
    createDirectCheckout: () => capability,
    wsUrl: "ws://localhost",
  });
  const wrapper = ({ children }: PropsWithChildren) => (
    <AppHostConfigProvider value={hostConfig}>
      <LogProvider diagnostics={diagnostics}>
        <DirectCheckoutProvider>{children}</DirectCheckoutProvider>
      </LogProvider>
    </AppHostConfigProvider>
  );
  const rendered = renderHook(
    () =>
      useDirectCheckoutFlow({
        canSubscribe: true,
        enabled: true,
        organizationId,
        onPaid: onActivated,
      }),
    { wrapper },
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  rendered.result.current.hostRef.current = host;
  return { ...rendered, host };
}
