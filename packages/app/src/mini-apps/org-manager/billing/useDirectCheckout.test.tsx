import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, waitFor } from "@testing-library/react";
import {
  billingRequest,
  createBillingEngine,
} from "../../../../test/helpers/billing/billingEngine";
import {
  capabilityWith,
  createCapturingDiagnostics,
  OPTION,
  renderFlow,
  restoreDirectCheckoutSpies,
  stubCheckoutEngine,
} from "../../../../test/helpers/billing/directCheckoutTestKit";
import {
  openCollectingCheckout,
  openControlledDirectCheckout,
} from "../../../../test/helpers/org-manager/directCheckoutHarness";
import * as IdentityEngine from "../../../providers/engine/useIdentityEngineClient";
import { CHECKOUT_LABELS } from "./checkoutCopy";

afterEach(restoreDirectCheckoutSpies);

test("loads the purchasable option when the platform supports checkout", async () => {
  stubCheckoutEngine();
  const { capability } = capabilityWith({});
  const { result } = renderFlow(capability);

  await waitFor(() => expect(result.current.options).toEqual([OPTION]));
  expect(result.current.available).toBe(true);
  expect(result.current.phase.kind).toBe("idle");
});

test("the plans load once the identity has an engine", async () => {
  const engine = spyOn(
    IdentityEngine,
    "useIdentityEngineClient",
  ).mockReturnValue(null);
  try {
    const { capability } = capabilityWith({});
    const { rerender, result } = renderFlow(capability);
    await act(async () => undefined);
    expect(result.current.error).toBeNull();
    expect(result.current.options).toEqual([]);

    engine.mockReturnValue(
      createBillingEngine({ getStripeOptions: () => ({ options: [OPTION] }) }),
    );
    rerender();
    await waitFor(() => expect(result.current.options).toEqual([OPTION]));
    expect(result.current.error).toBeNull();
  } finally {
    engine.mockRestore();
  }
});

test("begin mounts into the panel's host and tracks the form's email", async () => {
  const { host, mounted, result } = await openCollectingCheckout();

  expect(mounted[0]?.host).toBe(host);
  expect(result.current.billingEmailComplete).toBe(false);

  act(() => mounted[0]?.onBillingEmailChange("buyer@example.com"));
  expect(result.current.billingEmailComplete).toBe(true);

  act(() => mounted[0]?.onBillingEmailChange(null));
  expect(result.current.billingEmailComplete).toBe(false);
});

test("an abandoned element's email event cannot unlock Pay", async () => {
  const { mounted, result } = await openCollectingCheckout();
  act(() => result.current.cancel());

  await act(async () => result.current.begin(OPTION));
  await waitFor(() => expect(mounted).toHaveLength(2));
  act(() => mounted[0]?.onBillingEmailChange("stale@example.com"));

  expect(result.current.billingEmailComplete).toBe(false);
});

test("a declined card keeps the element mounted so it can be corrected", async () => {
  const unmount = mock(() => undefined);
  const { result } = await openCollectingCheckout({
    session: {
      confirm: () =>
        Promise.resolve({ kind: "declined", message: "Card declined." }),
      unmount,
    },
  });

  await act(async () => result.current.confirm());

  await waitFor(() => expect(result.current.error).toBe("Card declined."));
  expect(result.current.phase.kind).toBe("collecting");
  expect(unmount).not.toHaveBeenCalled();
});

test("a successful payment tears down and hands off to activation", async () => {
  const unmount = mock(() => undefined);
  const onActivated = mock(() => undefined);
  const { result } = await openCollectingCheckout({
    onPaid: onActivated,
    session: {
      confirm: () => Promise.resolve({ kind: "succeeded" }),
      unmount,
    },
  });

  await act(async () => result.current.confirm());

  // Back to idle — the shared billing view owns the activation-pending
  // display, so the checkout does not park in a state with no exit.
  await waitFor(() => expect(result.current.phase.kind).toBe("idle"));
  expect(unmount).toHaveBeenCalledTimes(1);
  // The entitlement arrives via the webhook, so the panel must re-read billing
  // rather than assume the org can sync.
  expect(onActivated).toHaveBeenCalledTimes(1);
});

test("cancel unmounts the element and returns to idle", async () => {
  const unmount = mock(() => undefined);
  const { result } = await openCollectingCheckout({ session: { unmount } });

  act(() => result.current.cancel());

  expect(unmount).toHaveBeenCalledTimes(1);
  expect(result.current.phase.kind).toBe("idle");
  expect(result.current.error).toBeNull();
});

test("unmounting the panel tears the element down", async () => {
  const unmount = mock(() => undefined);
  const { unmount: unmountHook } = await openCollectingCheckout({
    session: { unmount },
  });

  unmountHook();

  expect(unmount).toHaveBeenCalledTimes(1);
});

test("a form that cannot mount surfaces an error and stays idle", async () => {
  stubCheckoutEngine();
  const failure = new Error("The payment form could not be loaded.");
  const { capability } = capabilityWith(
    {},
    { failMounts: 1, mountError: failure },
  );
  const { captured, diagnostics } = createCapturingDiagnostics();
  const { result } = renderFlow(capability, undefined, "org-1", diagnostics);
  await waitFor(() => expect(result.current.options).toEqual([OPTION]));

  await act(async () => result.current.begin(OPTION));

  await waitFor(() => expect(result.current.error).not.toBeNull());
  expect(result.current.phase.kind).toBe("idle");
  // The original Error reaches diagnostics, not just the generic label.
  expect(captured).toEqual([failure]);
});

test("the form opens for the offer, and only Pay starts the subscription", async () => {
  const { mounted, billing, result } = await openCollectingCheckout();
  expect(mounted[0]?.price).toEqual({ amount: 99, currency: "usd" });
  expect(billing.createStripeCheckout).not.toHaveBeenCalled();

  await act(async () => result.current.confirm());

  await waitFor(() => expect(result.current.phase.kind).toBe("idle"));
  expect(billing.createStripeCheckout).toHaveBeenCalledWith(
    billingRequest("org-1", { priceId: OPTION.priceId }),
  );
});

test("a Pay for a plan no longer offered closes the form and offers the current plans", async () => {
  const team = { ...OPTION, priceId: "price_team_5", unitAmount: 1000 };
  const reloaded = Promise.withResolvers<{ options: (typeof OPTION)[] }>();
  let loads = 0;
  const unmount = mock(() => undefined);
  const { captured, mounted, billing, result } = await openCollectingCheckout({
    session: { unmount },
    answers: {
      createStripeCheckout: () =>
        Promise.reject(
          Object.assign(new Error("plan unavailable"), {
            code: "billing_checkout_plan_unavailable",
          }),
        ),
      getStripeOptions: () => {
        loads += 1;
        return loads === 1
          ? Promise.resolve({ options: [OPTION] })
          : reloaded.promise;
      },
    },
  });

  await act(async () => result.current.confirm());

  await waitFor(() => expect(result.current.phase.kind).toBe("idle"));
  expect(result.current.error).toBe(CHECKOUT_LABELS.planUnavailable);
  expect(unmount).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(billing.getStripeOptions).toHaveBeenCalledTimes(2),
  );
  // While the plans reload there is no offer, so the refused one cannot be
  // opened again.
  expect(result.current.options).toEqual([]);
  await act(async () => result.current.begin(OPTION));
  expect(mounted).toHaveLength(1);

  await act(async () => reloaded.resolve({ options: [team] }));
  await waitFor(() => expect(result.current.options).toEqual([team]));
  await act(async () => result.current.begin(team));
  await waitFor(() => expect(mounted).toHaveLength(2));
  expect(mounted[1]?.price).toEqual({ amount: 1000, currency: "usd" });
  // An expected outcome, not a failure to report.
  expect(captured).toEqual([]);
});

test("switching plans re-prices the open form, and Pay starts the new plan", async () => {
  const team = { ...OPTION, priceId: "price_team_5", unitAmount: 1000 };
  const { billing, prices, result } = await openCollectingCheckout({
    expectedOptions: [OPTION, team],
    answers: {
      getStripeOptions: () => Promise.resolve({ options: [OPTION, team] }),
    },
  });

  act(() => result.current.changePlan(team));

  expect(result.current.chosen).toBe(team);
  expect(prices).toEqual([{ amount: 1000, currency: "usd" }]);
  await act(async () => result.current.confirm());
  await waitFor(() => expect(result.current.phase.kind).toBe("idle"));
  expect(billing.createStripeCheckout).toHaveBeenCalledWith(
    billingRequest("org-1", { priceId: team.priceId }),
  );
});

test("a thrown confirm keeps the element mounted and is reported", async () => {
  const failure = new Error("network dropped");
  const unmount = mock(() => undefined);
  const { captured, result } = await openCollectingCheckout({
    session: {
      confirm: () => Promise.reject(failure),
      unmount,
    },
  });

  await act(async () => result.current.confirm());

  await waitFor(() => expect(result.current.error).not.toBeNull());
  expect(result.current.phase.kind).toBe("collecting");
  expect(unmount).not.toHaveBeenCalled();
  expect(captured).toEqual([failure]);
});

test("a paid checkout marks activation pending rather than a lone refresh", async () => {
  const onPaid = mock(() => undefined);
  const { result } = await openCollectingCheckout({
    onPaid,
    session: { confirm: () => Promise.resolve({ kind: "succeeded" }) },
  });

  await act(async () => result.current.confirm());

  // The entitlement lands asynchronously via the provider webhook, so the
  // panel must poll — a single refresh would usually read the old status.
  await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
});

test("switching organizations tears down an in-flight checkout", async () => {
  const unmount = mock(() => undefined);
  const { rerender, result } = await openControlledDirectCheckout(
    { organizationId: "org-1" },
    ({ organizationId }) => ({
      canSubscribe: true,
      enabled: true,
      organizationId,
      onPaid: () => undefined,
    }),
    { unmount },
  );

  rerender({ organizationId: "org-2" });

  // The form shows org-1's plan; paying it after the switch would charge the
  // wrong organization's offer.
  expect(unmount).toHaveBeenCalledTimes(1);
  expect(result.current.phase.kind).toBe("idle");
});

test("disabling the checkout mid-flow tears the element down", async () => {
  const unmount = mock(() => undefined);
  const { rerender, result } = await openControlledDirectCheckout(
    { enabled: true },
    ({ enabled }) => ({
      canSubscribe: true,
      enabled,
      organizationId: "org-1",
      onPaid: () => undefined,
    }),
    { unmount },
  );

  // e.g. another admin's purchase lands and the org starts syncing: the panel
  // stops rendering the checkout, so its host would vanish under a live
  // session.
  rerender({ enabled: false });

  expect(unmount).toHaveBeenCalledTimes(1);
  expect(result.current.phase.kind).toBe("idle");
});

test("the checkout stays starting until the mounted form is ready", async () => {
  stubCheckoutEngine();
  const { capability, mounted } = capabilityWith({}, { formReady: false });
  const { result } = renderFlow(capability);
  await waitFor(() => expect(result.current.options).toEqual([OPTION]));

  await act(async () => result.current.begin(OPTION));
  await waitFor(() => expect(mounted).toHaveLength(1));
  expect(result.current.phase.kind).toBe("starting");

  act(() => mounted[0]?.onReady());
  expect(result.current.phase.kind).toBe("collecting");
});

test("a form that fails to load unmounts its session and reports why", async () => {
  stubCheckoutEngine();
  const unmount = mock(() => undefined);
  const { capability, mounted } = capabilityWith(
    { unmount },
    { formReady: false },
  );
  const { captured, diagnostics } = createCapturingDiagnostics();
  const { result } = renderFlow(capability, undefined, "org-1", diagnostics);
  await waitFor(() => expect(result.current.options).toEqual([OPTION]));
  await act(async () => result.current.begin(OPTION));
  await waitFor(() => expect(mounted).toHaveLength(1));
  const failure = new Error("The payment form could not be loaded.");

  act(() => mounted[0]?.onLoadError(failure));

  expect(result.current.phase.kind).toBe("idle");
  expect(result.current.error).toBe(CHECKOUT_LABELS.unavailable);
  expect(unmount).toHaveBeenCalledTimes(1);
  // The original Error reaches diagnostics, not just the generic label.
  expect(captured).toEqual([failure]);
});
