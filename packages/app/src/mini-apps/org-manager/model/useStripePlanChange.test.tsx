import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { StripePlanChange } from "@tearleads/validators/response";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import { LogProvider } from "../../../providers/logging/LogProvider";
import * as sdk from "../../../providers/sdk/TearleadsProvider";
import { useStripePlanChange } from "./useStripePlanChange";

afterEach(cleanup);

test("confirming twice before the page shows the first asks for one change", async () => {
  const option = {
    currency: "usd",
    interval: "month",
    intervalCount: 1,
    priceId: "price_team",
    productName: "Team Sync",
    seatLimit: 5,
    tierId: "team_5" as const,
    unitAmount: 999,
  };
  const changed = createDeferred<StripePlanChange>();
  const changeStripePlan = mock(
    (_priceId: string, _seats: number, _organizationId: string) =>
      changed.promise,
  );
  using _sdk = spyOn(sdk, "useTearleads").mockReturnValue({
    organizations: {
      changeStripePlan,
      loadStripeCheckoutOptions: async () => ({ options: [option] }),
    },
  } as never);
  const refresh = mock(async () => undefined);
  const { result } = renderHook(
    () =>
      useStripePlanChange({
        organizationId: "org-1",
        refresh,
        rosterSeatCount: 1,
        seatCount: 1,
      }),
    { wrapper: LogProvider },
  );
  await waitFor(() => expect(result.current.offer.status).toBe("ready"));
  act(() => result.current.choose(option));

  act(() => {
    result.current.confirm();
    result.current.confirm();
  });
  expect(result.current.state.kind).toBe("changing");
  expect(changeStripePlan).toHaveBeenCalledTimes(1);
  expect(changeStripePlan).toHaveBeenCalledWith("price_team", 1, "org-1");

  await act(async () => changed.resolve("upgraded"));
  expect(refresh).toHaveBeenCalledTimes(1);
});
