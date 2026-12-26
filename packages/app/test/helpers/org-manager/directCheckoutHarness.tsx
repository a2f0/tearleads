import { expect } from "bun:test";
import type {
  DirectCheckoutCapability,
  DirectCheckoutSession,
} from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { useDirectCheckoutFlow } from "../../../src/mini-apps/org-manager/billing/useDirectCheckout";
import { DirectCheckoutProvider } from "../../../src/providers/direct-checkout/DirectCheckoutProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LogProvider } from "../../../src/providers/logging/LogProvider";
import {
  capabilityWith,
  createCapturingDiagnostics,
  type MountInput,
  OPTION,
  renderFlow,
  stubTearleads,
} from "../directCheckoutTestKit";
import { createHostConfigForTest } from "../testHostConfig";

type DirectCheckoutFlowState = ReturnType<typeof useDirectCheckoutFlow>;

export interface CollectingCheckoutFlow {
  readonly capability: DirectCheckoutCapability;
  readonly captured: unknown[];
  readonly host: HTMLDivElement;
  readonly mounted: MountInput[];
  readonly organizations: ReturnType<typeof stubTearleads>;
  readonly prices: MountInput["price"][];
  readonly result: { readonly current: DirectCheckoutFlowState };
  readonly unmount: () => void;
}

export async function openCollectingCheckout(options?: {
  readonly beginOption?: typeof OPTION;
  readonly expectedOptions?: ReadonlyArray<typeof OPTION>;
  readonly onPaid?: () => void;
  readonly organizationId?: string;
  readonly session?: Partial<DirectCheckoutSession>;
  readonly tearleads?: Parameters<typeof stubTearleads>[0];
}): Promise<CollectingCheckoutFlow> {
  const organizations = stubTearleads(options?.tearleads);
  const { capability, mounted, prices } = capabilityWith(
    options?.session ?? {},
  );
  const { captured, diagnostics } = createCapturingDiagnostics();
  const rendered = renderFlow(
    capability,
    options?.onPaid,
    options?.organizationId,
    diagnostics,
  );
  const expectedOptions = options?.expectedOptions ?? [OPTION];
  const beginOption = options?.beginOption ?? OPTION;
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([...expectedOptions]),
  );
  await act(async () => rendered.result.current.begin(beginOption));
  await waitFor(() =>
    expect(rendered.result.current.phase.kind).toBe("collecting"),
  );
  return {
    capability,
    captured,
    host: rendered.host,
    mounted,
    organizations,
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
  stubTearleads();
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
