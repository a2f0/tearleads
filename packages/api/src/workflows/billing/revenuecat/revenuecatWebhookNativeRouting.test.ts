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

test("a new native purchase cannot overwrite a restored organization binding", async () => {
  const { user } = await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: restoredOrganizationId,
    subscriptionId: "restored-subscription",
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    buildNativeWebhookEvent({
      appUserId: user.userId,
      organizationId: restoredOrganizationId,
      store: "APP_STORE",
      subscriptionId: "new-subscription",
      type: "INITIAL_PURCHASE",
    }),
  );

  expect(outcome).toEqual({
    reason: "Native purchases may only fund the buyer's personal organization",
    status: "ignored",
  });
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "restored-subscription",
  );
});

test("native lifecycle events route by subscription across two store bindings", async () => {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: personalOrganizationId,
    subscriptionId: "apple-subscription",
  });
  await bindOrg({
    buyerId: user.userId,
    organizationId: restoredOrganizationId,
    store: "PLAY_STORE",
    subscriptionId: "play-subscription",
  });

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: restoredOrganizationId,
        store: "APP_STORE",
        subscriptionId: "apple-subscription",
        type: "RENEWAL",
      }),
    ),
  ).toMatchObject({
    organizationId: personalOrganizationId,
    status: "applied",
  });
  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: personalOrganizationId,
        store: "PLAY_STORE",
        subscriptionId: "play-subscription",
        type: "RENEWAL",
      }),
    ),
  ).toMatchObject({
    organizationId: restoredOrganizationId,
    status: "applied",
  });
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "apple-subscription",
  );
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "play-subscription",
  );

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: restoredOrganizationId,
        store: "PLAY_STORE",
        type: "RENEWAL",
      }),
    ),
  ).toEqual({
    reason: "Event carried no organization id",
    status: "ignored",
  });
});

test("a missing receipt id routes to the unique restored binding", async () => {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: restoredOrganizationId,
    subscriptionId: "restored-subscription-with-omitted-event-id",
  });

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: personalOrganizationId,
        store: "APP_STORE",
        type: "RENEWAL",
      }),
    ),
  ).toMatchObject({
    organizationId: restoredOrganizationId,
    status: "applied",
  });
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "restored-subscription-with-omitted-event-id",
  );
});

test("a receipt-less lifecycle event fails closed across retained bindings", async () => {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  const disabledOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: disabledOrganizationId,
    status: "disabled",
    subscriptionId: "disabled-retained-subscription",
  });
  await bindOrg({
    buyerId: user.userId,
    organizationId: personalOrganizationId,
    subscriptionId: "active-retained-subscription",
  });

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: personalOrganizationId,
        store: "APP_STORE",
        type: "RENEWAL",
      }),
    ),
  ).toEqual({
    reason: "Event carried no organization id",
    status: "ignored",
  });
  expect(await readBillingSubscriptionId(disabledOrganizationId)).toBe(
    "disabled-retained-subscription",
  );
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "active-retained-subscription",
  );
});

test("a receipt-less initial purchase cannot overwrite a restored binding", async () => {
  const { user } = await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: restoredOrganizationId,
    subscriptionId: "restored-subscription-before-receipt-less-purchase",
  });

  expect(
    await runRevenueCatWebhookWorkflow(
      db,
      buildNativeWebhookEvent({
        appUserId: user.userId,
        organizationId: restoredOrganizationId,
        store: "PLAY_STORE",
        type: "INITIAL_PURCHASE",
      }),
    ),
  ).toEqual({
    reason: "Native purchases may only fund the buyer's personal organization",
    status: "ignored",
  });
  expect(await readBillingSubscriptionId(restoredOrganizationId)).toBe(
    "restored-subscription-before-receipt-less-purchase",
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
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        buildNativeWebhookEvent({
          appUserId: user.userId,
          organizationId: personalOrganizationId,
          store: "APP_STORE",
          subscriptionId: `${type.toLowerCase()}-unknown-subscription`,
          type,
        }),
      ),
    ).toEqual({
      reason: "Native event conflicts with an existing native subscription",
      status: "retry",
    });
  }
  expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
    "known-personal-subscription",
  );
});

test("a replacement Play token fails closed across same-tier bindings", async () => {
  const { organizationId: personalOrganizationId, user } =
    await registerPersonalOrganization();
  const restoredOrganizationId = await createSecondaryOrganization(user);
  await bindOrg({
    buyerId: user.userId,
    organizationId: personalOrganizationId,
    store: "PLAY_STORE",
    subscriptionId: "first-play-subscription",
  });
  await bindOrg({
    buyerId: user.userId,
    organizationId: restoredOrganizationId,
    store: "PLAY_STORE",
    subscriptionId: "second-play-subscription",
  });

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
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        buildNativeWebhookEvent({
          appUserId: user.userId,
          newProductId: "sync_team_5_monthly",
          organizationId: personalOrganizationId,
          store: "PLAY_STORE",
          subscriptionId: "unrelated-play-subscription",
          type: "PRODUCT_CHANGE",
        }),
      ),
    ).toEqual({
      reason: "Product change does not match a bound native subscription",
      status: "ignored",
    });
    expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
      sourceSubscriptionId,
    );
  });
}

for (const eventType of ["INITIAL_PURCHASE", "RENEWAL"] as const) {
  test(`an applied Play change routes its ${eventType} despite a wrong orgId`, async () => {
    const { organizationId: personalOrganizationId, user } =
      await registerPersonalOrganization();
    const restoredId = await createSecondaryOrganization(user);
    const caseId = crypto.randomUUID();
    const unrelatedSubscriptionId = `unrelated-team-subscription-${caseId}`;
    const predecessorToken = `restored-solo-subscription-${caseId}`;
    const replacementToken = `applied-replacement-play-token-${caseId}`;
    await bindOrg({
      buyerId: user.userId,
      organizationId: personalOrganizationId,
      productId: "sync_team_5_monthly",
      subscriptionId: unrelatedSubscriptionId,
    });
    await bindOrg({
      buyerId: user.userId,
      organizationId: restoredId,
      productId: "sync_solo_monthly",
      store: "PLAY_STORE",
      subscriptionId: predecessorToken,
    });
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        buildNativeWebhookEvent({
          appUserId: user.userId,
          newProductId: "sync_team_5_monthly",
          organizationId: personalOrganizationId,
          store: "PLAY_STORE",
          subscriptionId: predecessorToken,
          type: "PRODUCT_CHANGE",
        }),
      ),
    ).toMatchObject({ organizationId: restoredId, status: "applied" });
    expect(
      await runRevenueCatWebhookWorkflow(
        db,
        buildNativeWebhookEvent({
          appUserId: user.userId,
          organizationId: personalOrganizationId,
          productId: "sync_team_5_monthly",
          store: "PLAY_STORE",
          subscriptionId: replacementToken,
          type: eventType,
        }),
        undefined,
        {
          revenuecat: playReplacementApiDeps({
            appUserId: user.userId,
            predecessorSubscriptionId: predecessorToken,
            productId: "sync_team_5_monthly",
            replacementSubscriptionId: replacementToken,
          }),
        },
      ),
    ).toMatchObject({ organizationId: restoredId, status: "applied" });
    expect(await readBillingSubscriptionId(restoredId)).toBe(replacementToken);
    expect(await readBillingProductId(restoredId)).toBe("sync_team_5_monthly");
    expect(await readBillingSubscriptionId(personalOrganizationId)).toBe(
      unrelatedSubscriptionId,
    );
  });
}
