import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import { registerPersonalOrganization } from "../../../../test/helpers/billing/revenuecatTransferFixtures";
import {
  buildNativeWebhookEvent,
  createSecondaryOrganization,
  readBillingProductId,
  readBillingSubscriptionId,
  seedNativeSubscriptionBinding,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

function bindOrg(input: {
  buyerId: string;
  organizationId: string;
  productId?: string;
  status?: "active" | "disabled";
  store?: "APP_STORE" | "PLAY_STORE";
  subscriptionId: string;
}) {
  return seedNativeSubscriptionBinding({ ...input, seatCount: 1 });
}

async function setupPersonalAndSecondaryBindings(
  bindings: ReadonlyArray<{
    readonly productId?: string;
    readonly status?: "active" | "disabled";
    readonly store?: "APP_STORE" | "PLAY_STORE";
    readonly subscriptionId: string;
    readonly target: "personal" | "secondary";
  }>,
) {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  for (const binding of bindings) {
    await bindOrg({
      buyerId: user.userId,
      organizationId:
        binding.target === "personal"
          ? personalOrganizationId
          : restoredOrganizationId,
      ...(binding.productId !== undefined
        ? { productId: binding.productId }
        : {}),
      ...(binding.status !== undefined ? { status: binding.status } : {}),
      ...(binding.store !== undefined ? { store: binding.store } : {}),
      subscriptionId: binding.subscriptionId,
    });
  }
  return { personalOrganizationId, restoredOrganizationId, user };
}

async function expectNativeOutcome(
  input: Parameters<typeof buildNativeWebhookEvent>[0],
  expected: { readonly reason: string; readonly status: "ignored" | "retry" },
): Promise<void> {
  expect(
    await runRevenueCatWebhookWorkflow(db, buildNativeWebhookEvent(input)),
  ).toEqual(expected);
}

async function expectNativeApplied(
  input: Parameters<typeof buildNativeWebhookEvent>[0],
  organizationId: string,
  deps?: Parameters<typeof runRevenueCatWebhookWorkflow>[3],
): Promise<void> {
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent(input),
      undefined,
      deps,
    ),
  ).toMatchObject({ organizationId, status: "applied" });
}

test.each([
  [
    "a new native purchase cannot overwrite a restored organization binding",
    "restored-subscription",
    "APP_STORE" as const,
    "new-subscription",
  ],
  [
    "a receipt-less initial purchase cannot overwrite a restored binding",
    "restored-subscription-before-receipt-less-purchase",
    "PLAY_STORE" as const,
    undefined,
  ],
] as const)(
  "%s",
  async (_name, existingSubscriptionId, store, incomingSubscriptionId) => {
    const { restoredOrganizationId, user } =
      await setupPersonalAndSecondaryBindings([
        { subscriptionId: existingSubscriptionId, target: "secondary" },
      ]);

    await expectNativeOutcome(
      {
        appUserId: user.userId,
        organizationId: restoredOrganizationId,
        store,
        ...(incomingSubscriptionId !== undefined
          ? { subscriptionId: incomingSubscriptionId }
          : {}),
        type: "INITIAL_PURCHASE",
      },
      {
        reason:
          "Native purchases may only fund the buyer's personal organization",
        status: "ignored",
      },
    );
    expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
      existingSubscriptionId,
    );
  },
);

test("native lifecycle events route by subscription across two store bindings", async () => {
  const { personalOrganizationId, restoredOrganizationId, user } =
    await setupPersonalAndSecondaryBindings([
      { subscriptionId: "apple-subscription", target: "personal" },
      {
        store: "PLAY_STORE",
        subscriptionId: "play-subscription",
        target: "secondary",
      },
    ]);

  await expectNativeApplied(
    {
      appUserId: user.userId,
      organizationId: restoredOrganizationId,
      store: "APP_STORE",
      subscriptionId: "apple-subscription",
      type: "RENEWAL",
    },
    personalOrganizationId,
  );
  await expectNativeApplied(
    {
      appUserId: user.userId,
      organizationId: personalOrganizationId,
      store: "PLAY_STORE",
      subscriptionId: "play-subscription",
      type: "RENEWAL",
    },
    restoredOrganizationId,
  );
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "apple-subscription",
  );
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "play-subscription",
  );

  await expectNativeOutcome(
    {
      appUserId: user.userId,
      organizationId: restoredOrganizationId,
      store: "PLAY_STORE",
      type: "RENEWAL",
    },
    { reason: "Event carried no organization id", status: "ignored" },
  );
});

test("a missing receipt id routes to the unique restored binding", async () => {
  const { personalOrganizationId, restoredOrganizationId, user } =
    await setupPersonalAndSecondaryBindings([
      {
        subscriptionId: "restored-subscription-with-omitted-event-id",
        target: "secondary",
      },
    ]);

  await expectNativeApplied(
    {
      appUserId: user.userId,
      organizationId: personalOrganizationId,
      store: "APP_STORE",
      type: "RENEWAL",
    },
    restoredOrganizationId,
  );
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "restored-subscription-with-omitted-event-id",
  );
});

test("a receipt-less lifecycle event fails closed across retained bindings", async () => {
  const {
    personalOrganizationId,
    restoredOrganizationId: disabledOrganizationId,
    user,
  } = await setupPersonalAndSecondaryBindings([
    {
      status: "disabled",
      subscriptionId: "disabled-retained-subscription",
      target: "secondary",
    },
    { subscriptionId: "active-retained-subscription", target: "personal" },
  ]);

  await expectNativeOutcome(
    {
      appUserId: user.userId,
      organizationId: personalOrganizationId,
      store: "APP_STORE",
      type: "RENEWAL",
    },
    { reason: "Event carried no organization id", status: "ignored" },
  );
  expect(await readBillingSubscriptionId(disabledOrganizationId)).toBe(
    "disabled-retained-subscription",
  );
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "active-retained-subscription",
  );
});

test("unmatched native lifecycle receipts cannot use the mutable orgId", async () => {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  await bindOrg({
    buyerId: user.userId,
    organizationId: personalOrganizationId,
    subscriptionId: "known-personal-subscription",
  });
  for (const type of ["RENEWAL", "EXPIRATION"] as const) {
    await expectNativeOutcome(
      {
        appUserId: user.userId,
        organizationId: personalOrganizationId,
        store: "APP_STORE",
        subscriptionId: `${type.toLowerCase()}-unknown-subscription`,
        type,
      },
      {
        reason: "Native event conflicts with an existing native subscription",
        status: "retry",
      },
    );
  }
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "known-personal-subscription",
  );
});

test("a replacement Play token fails closed across same-tier bindings", async () => {
  const { personalOrganizationId, restoredOrganizationId, user } =
    await setupPersonalAndSecondaryBindings([
      {
        store: "PLAY_STORE",
        subscriptionId: "first-play-subscription",
        target: "personal",
      },
      {
        store: "PLAY_STORE",
        subscriptionId: "second-play-subscription",
        target: "secondary",
      },
    ]);

  const replacementEvent = buildNativeWebhookEvent({
    appUserId: user.userId,
    newProductId: "sync_team_5_monthly",
    organizationId: restoredOrganizationId,
    store: "PLAY_STORE",
    subscriptionId: "replacement-play-token",
    type: "PRODUCT_CHANGE",
  });
  expect(await runRevenueCatWebhookWorkflow(db, replacementEvent)).toEqual({
    reason: "Product change does not match a bound native subscription",
    status: "ignored",
  });
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "first-play-subscription",
  );
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "second-play-subscription",
  );

  expect(
    await runRevenueCatWebhookWorkflow(db, {
      ...replacementEvent,
      id: crypto.randomUUID(),
      type: "INITIAL_PURCHASE",
    }),
  ).toEqual({
    reason: "Native purchases may only fund the buyer's personal organization",
    status: "ignored",
  });
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "second-play-subscription",
  );
});

for (const [sourceStore, sourceSubscriptionId] of [
  ["APP_STORE", "app-store-source-subscription"],
  ["PLAY_STORE", "bound-play-subscription"],
] as const) {
  test(`an unrelated Play change cannot select the buyer's sole ${sourceStore} binding`, async () => {
    const { organizationId: personalOrganizationId, user } =
      await registerPersonalOrganization();
    await bindOrg({
      buyerId: user.userId,
      organizationId: personalOrganizationId,
      store: sourceStore,
      subscriptionId: sourceSubscriptionId,
    });
    await expectNativeOutcome(
      {
        appUserId: user.userId,
        newProductId: "sync_team_5_monthly",
        organizationId: personalOrganizationId,
        store: "PLAY_STORE",
        subscriptionId: "unrelated-play-subscription",
        type: "PRODUCT_CHANGE",
      },
      {
        reason: "Product change does not match a bound native subscription",
        status: "ignored",
      },
    );
    expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
      sourceSubscriptionId,
    );
  });
}

for (const eventType of ["INITIAL_PURCHASE", "RENEWAL"] as const) {
  test(`an applied Play change routes its ${eventType} despite a wrong orgId`, async () => {
    const caseId = crypto.randomUUID();
    const unrelatedSubscriptionId = `unrelated-team-subscription-${caseId}`;
    const predecessorToken = `restored-solo-subscription-${caseId}`;
    const replacementToken = `applied-replacement-play-token-${caseId}`;
    const {
      personalOrganizationId,
      restoredOrganizationId: restoredId,
      user,
    } = await setupPersonalAndSecondaryBindings([
      {
        productId: "sync_team_5_monthly",
        subscriptionId: unrelatedSubscriptionId,
        target: "personal",
      },
      {
        productId: "sync_solo_monthly",
        store: "PLAY_STORE",
        subscriptionId: predecessorToken,
        target: "secondary",
      },
    ]);
    await expectNativeApplied(
      {
        appUserId: user.userId,
        newProductId: "sync_team_5_monthly",
        organizationId: personalOrganizationId,
        store: "PLAY_STORE",
        subscriptionId: predecessorToken,
        type: "PRODUCT_CHANGE",
      },
      restoredId,
    );
    await expectNativeApplied(
      {
        appUserId: user.userId,
        organizationId: personalOrganizationId,
        productId: "sync_team_5_monthly",
        store: "PLAY_STORE",
        subscriptionId: replacementToken,
        type: eventType,
      },
      restoredId,
      {
        revenuecat: playReplacementApiDeps({
          appUserId: user.userId,
          predecessorSubscriptionId: predecessorToken,
          productId: "sync_team_5_monthly",
          replacementSubscriptionId: replacementToken,
        }),
      },
    );
    expect(await readBillingSubscriptionId(restoredId)).toBe(replacementToken);
    expect(await readBillingProductId(restoredId)).toBe("sync_team_5_monthly");
    expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
      unrelatedSubscriptionId,
    );
  });
}
