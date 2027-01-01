import { expect, spyOn, test } from "bun:test";
import { workersFetch } from "../../test/helpers/workersFetch";
import { getStripeSyncOption } from "./stripePrice";

const ENV = {
  STRIPE_SECRET_KEY: "sk_test",
  STRIPE_SYNC_TEAM_5_PRICE_ID: "price_team_5",
};
const VALID_PRICE = {
  active: true,
  currency: "usd",
  id: "price_team_5",
  product: { active: true, id: "prod_sync" },
  recurring: { interval: "month", interval_count: 1 },
  unit_amount: 1_000,
};

function responseFetch(body: unknown, status = 200): typeof fetch {
  return workersFetch(async () => Response.json(body, { status }));
}

test("a valid configured Price becomes the tier's purchasable option", async () => {
  expect(
    await getStripeSyncOption("team_5", {
      env: ENV,
      fetchImpl: responseFetch(VALID_PRICE),
    }),
  ).toMatchObject({ priceId: "price_team_5", seatLimit: 5, unitAmount: 1_000 });
});

async function expectRejectedPrice(
  body: Record<string, unknown>,
  message: string,
  details: Record<string, unknown>,
) {
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(
      await getStripeSyncOption("team_5", {
        env: ENV,
        fetchImpl: responseFetch(body),
      }),
    ).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      message,
      expect.objectContaining({ ...details, tierId: "team_5" }),
    );
  } finally {
    errorSpy.mockRestore();
  }
}

test("a configured Price with mismatched tier economics is rejected and logged", async () => {
  await expectRejectedPrice(
    { ...VALID_PRICE, unit_amount: 2_000 },
    "Configured Stripe Price does not match its billing tier",
    {},
  );
});

test("an inactive configured Price is rejected with an operator diagnostic", async () => {
  await expectRejectedPrice(
    { ...VALID_PRICE, active: false },
    "Configured Stripe catalog entry is unusable",
    { reason: "Price is inactive" },
  );
});

test("an inactive associated Product is rejected with an operator diagnostic", async () => {
  await expectRejectedPrice(
    { ...VALID_PRICE, product: { active: false, id: "prod_sync" } },
    "Configured Stripe catalog entry is unusable",
    { productId: "prod_sync", reason: "Product is inactive" },
  );
});

test("a malformed Product expansion is rejected with an operator diagnostic", async () => {
  await expectRejectedPrice(
    { ...VALID_PRICE, product: "prod_sync" },
    "Configured Stripe catalog entry is unusable",
    { reason: "Expanded Product is missing or invalid" },
  );
});

test("a Stripe catalog lookup failure remains a provider error", async () => {
  await expect(
    getStripeSyncOption("team_5", {
      env: ENV,
      fetchImpl: responseFetch({}, 503),
    }),
  ).rejects.toMatchObject({ name: "StripeApiError", status: 503 });
});
