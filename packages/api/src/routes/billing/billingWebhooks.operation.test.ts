import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  billingWebhookWireHeaderNames,
  receiveRevenueCatWebhookOperation,
  receiveStripeWebhookOperation,
} from "@tearleads/validators/operation";
import { withIsolatedEnv } from "../../../test/helpers/billing/billingRouteFixtures";
import { expectRoutesRegisterOperations } from "../../../test/helpers/routes/operationRouteFixtures";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createRevenueCatWebhookRoute } from "./revenuecatWebhook";
import { createStripeWebhookRoute } from "./stripeWebhook";

const revenueCatSecret = "Bearer revenuecat-test-secret";
const stripeSecret = "whsec_stripe-test-secret";
const revenueCatAuthEnvKey = "REVENUECAT_WEBHOOK_AUTH_HEADER";
const stripeSecretEnvKey = "STRIPE_WEBHOOK_SECRET";

function stripeSignature(payload: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", stripeSecret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

test("billing webhook routes register from shared operations", () => {
  const runtime = {} as ApiServiceRuntime;
  expectRoutesRegisterOperations([
    {
      operation: receiveRevenueCatWebhookOperation,
      route: createRevenueCatWebhookRoute(runtime),
    },
    {
      operation: receiveStripeWebhookOperation,
      route: createStripeWebhookRoute(runtime),
    },
  ]);
});

test("billing webhooks fail closed before parsing when secrets are unset", async () => {
  await withIsolatedEnv(
    { [revenueCatAuthEnvKey]: undefined, [stripeSecretEnvKey]: undefined },
    async () => {
      const runtime = {} as ApiServiceRuntime;
      for (const [route, path] of [
        [
          createRevenueCatWebhookRoute(runtime),
          receiveRevenueCatWebhookOperation.path,
        ],
        [createStripeWebhookRoute(runtime), receiveStripeWebhookOperation.path],
      ] as const) {
        const response = await route.request(path, {
          body: "{",
          method: "POST",
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: "Webhook not configured",
        });
      }
    },
  );
});

test("RevenueCat authentication still precedes body parsing", async () => {
  await withIsolatedEnv(
    { [revenueCatAuthEnvKey]: revenueCatSecret },
    async () => {
      const route = createRevenueCatWebhookRoute({} as ApiServiceRuntime);
      const unauthorized = await route.request(
        receiveRevenueCatWebhookOperation.path,
        { body: "{", method: "POST" },
      );
      expect(unauthorized.status).toBe(401);
      expect(await unauthorized.json()).toEqual({ error: "Unauthorized" });

      for (const [body, error] of [
        ["{", "Invalid JSON body"],
        ["{}", "Invalid webhook payload"],
      ] as const) {
        const response = await route.request(
          receiveRevenueCatWebhookOperation.path,
          {
            body,
            headers: {
              [billingWebhookWireHeaderNames.revenueCatAuthorization]:
                revenueCatSecret,
            },
            method: "POST",
          },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error });
      }
    },
  );
});

test("Stripe authenticates the raw body before boundary JSON parsing", async () => {
  await withIsolatedEnv({ [stripeSecretEnvKey]: stripeSecret }, async () => {
    const route = createStripeWebhookRoute({} as ApiServiceRuntime);
    const unauthorized = await route.request(
      receiveStripeWebhookOperation.path,
      {
        body: "{",
        method: "POST",
      },
    );
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ error: "Invalid signature" });

    for (const payload of ["{", "[]", "{}"]) {
      const response = await route.request(receiveStripeWebhookOperation.path, {
        body: payload,
        headers: {
          [billingWebhookWireHeaderNames.stripeSignature]:
            stripeSignature(payload),
        },
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        outcome: "ignored",
        received: true,
      });
    }
  });
});
