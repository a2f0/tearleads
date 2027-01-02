import { expect } from "bun:test";
import type { DirectCheckoutSession } from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { useDirectCheckoutFlow } from "../../../src/mini-apps/org-manager/billing/useDirectCheckout";
import { DirectCheckoutProvider } from "../../../src/providers/direct-checkout/DirectCheckoutProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LogProvider } from "../../../src/providers/logging/LogProvider";
import type { BillingAnswers } from "../billing/billingEngine";
import {
  capabilityWith,
  createCapturingDiagnostics,
  type MountInput,
  OPTION,
  renderFlow,
  stubCheckoutEngine,
} from "../billing/directCheckoutTestKit";
import { createHostConfigForTest } from "../testHostConfig";

type DirectCheckoutFlowState = ReturnType<typeof useDirectCheckoutFlow>;

export interface CollectingCheckoutFlow {
  readonly captured: unknown[];
  readonly host: HTMLDivElement;
  readonly mounted: MountInput[];
  readonly billing: ReturnType<typeof stubCheckoutEngine>;
  readonly prices: MountInput["price"][];
  readonly result: { readonly current: DirectCheckoutFlowState };
  readonly unmount: () => void;
}

export async function openCollectingCheckout(options?: {
  readonly expectedOptions?: ReadonlyArray<typeof OPTION>;
  readonly onPaid?: () => void;
  readonly session?: Partial<DirectCheckoutSession>;
  readonly answers?: BillingAnswers;
}): Promise<CollectingCheckoutFlow> {
  const billing = stubCheckoutEngine(options?.answers);
  const { capability, mounted, prices } = capabilityWith(
    options?.session ?? {},
  );
  const { captured, diagnostics } = createCapturingDiagnostics();
  const rendered = renderFlow(
    capability,
    options?.onPaid,
    "org-1",
    diagnostics,
  );
  const expectedOptions = options?.expectedOptions ?? [OPTION];
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([...expectedOptions]),
  );
  await act(async () => rendered.result.current.begin(OPTION));
  await waitFor(() =>
    expect(rendered.result.current.phase.kind).toBe("collecting"),
  );
  return {
    captured,
    host: rendered.host,
    mounted,
    billing,
    prices,
    result: rendered.result,
    unmount: () => rendered.unmount(),
  };
}

export interface ControlledDirectCheckoutFlow<TProps> {
  readonly rerender: (props: TProps) => void;
  readonly result: { readonly current: DirectCheckoutFlowState };
}

export async function openControlledDirectCheckout<TProps>(
  initialProps: TProps,
  toFlowOptions: (props: TProps) => Parameters<typeof useDirectCheckoutFlow>[0],
  session: Partial<DirectCheckoutSession> = {},
): Promise<ControlledDirectCheckoutFlow<TProps>> {
  stubCheckoutEngine();
  const { capability } = capabilityWith(session);
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost",
    createDirectCheckout: () => capability,
    wsUrl: "ws://localhost",
  });
  const wrapper = ({ children }: PropsWithChildren) => (
    <AppHostConfigProvider value={hostConfig}>
      <LogProvider>
        <DirectCheckoutProvider>{children}</DirectCheckoutProvider>
      </LogProvider>
    </AppHostConfigProvider>
  );
  const rendered = renderHook(
    (props: TProps) => useDirectCheckoutFlow(toFlowOptions(props)),
    { initialProps, wrapper },
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  rendered.result.current.hostRef.current = host;
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([OPTION]),
  );
  await act(async () => rendered.result.current.begin(OPTION));
  await waitFor(() =>
    expect(rendered.result.current.phase.kind).toBe("collecting"),
  );
  return {
    rerender: (props: TProps) => rendered.rerender(props),
    result: rendered.result,
  };
}
