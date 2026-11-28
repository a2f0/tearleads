/**
 * Associates a paid Stripe subscription (direct web checkout, issue #1654)
 * with RevenueCat, which mirrors the entitlement lifecycle: RevenueCat ingests
 * renewals/cancellations from the connected Stripe account and emits the same
 * webhook events the rest of org sync billing already consumes. Stripe remains
 * authoritative for the web subscription's fixed tier and billing period.
 *
 * Two calls, in this order:
 *
 * 1. Create the customer (v2). Idempotent in effect: an existing customer
 *    answers 409, which is success for our purposes.
 * 2. Post the receipt (v1): `fetch_token` is the Stripe subscription id.
 *    RevenueCat has no v2 equivalent, and it authenticates with the project's
 *    Stripe app PUBLIC key rather than a secret key.
 *
 * Stripe-store events are routed exclusively from the durable Stripe binding
 * or immutable Stripe subscription metadata — never the customer-level `orgId`
 * subscriber attribute. Writing `orgId` here would serve no Stripe routing
 * path and would race concurrent native purchases for multi-org admins.
 *
 * Every call is safe to repeat, so a redelivered Stripe webhook can re-run
 * the association.
 */

import {
  REVENUECAT_API_ORIGIN,
  readRevenueCatV2Credentials,
} from "./revenueCatConfig";

/**
 * The RevenueCat project's Stripe app PUBLIC API key (`strp_…`); the receipts
 * endpoint authenticates Stripe receipts with it.
 */
const REVENUECAT_STRIPE_PUBLIC_API_KEY_ENV = "REVENUECAT_STRIPE_PUBLIC_API_KEY";

const REQUEST_TIMEOUT_MS = 10_000;

export interface RevenueCatAssociationDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

/** A RevenueCat association call failed and the webhook should be retried. */
export class RevenueCatAssociationError extends Error {
  constructor(operation: string, status: number, options?: ErrorOptions) {
    super(`RevenueCat ${operation} failed with status ${status}`, options);
    this.name = "RevenueCatAssociationError";
  }
}

export function isRevenueCatAssociationConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    readRevenueCatV2Credentials(env) !== null &&
    Boolean(env[REVENUECAT_STRIPE_PUBLIC_API_KEY_ENV]?.trim())
  );
}

async function postJson(input: {
  fetchImpl: typeof fetch;
  path: string;
  apiKey: string;
  operation: string;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Statuses to treat as success besides 2xx (e.g. 409 already-exists). */
  tolerateStatuses?: readonly number[];
}): Promise<void> {
  // Called without a receiver: Workers' `fetch` throws "Illegal invocation"
  // when invoked as a method of another object, as `input.fetchImpl(...)` is.
  const { fetchImpl } = input;
  let response: Response;
  try {
    response = await fetchImpl(`${REVENUECAT_API_ORIGIN}${input.path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
        ...input.headers,
      },
      body: JSON.stringify(input.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new RevenueCatAssociationError(input.operation, 0, { cause });
  }
  if (response.ok || input.tolerateStatuses?.includes(response.status)) {
    return;
  }
  throw new RevenueCatAssociationError(input.operation, response.status);
}

/**
 * Runs the association. Throws when unconfigured or when any call fails, so
 * the Stripe webhook responds non-2xx and Stripe redelivers.
 */
export async function associateStripeSubscription(
  input: {
    appUserId: string;
    organizationId: string;
    subscriptionId: string;
  },
  deps: RevenueCatAssociationDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const credentials = readRevenueCatV2Credentials(env);
  const stripePublicKey = env[REVENUECAT_STRIPE_PUBLIC_API_KEY_ENV]?.trim();
  if (!credentials || !stripePublicKey) {
    throw new RevenueCatAssociationError("association (unconfigured)", 0);
  }
  const { secretKey, projectId } = credentials;

  await postJson({
    fetchImpl,
    path: `/v2/projects/${encodeURIComponent(projectId)}/customers`,
    apiKey: secretKey,
    operation: "customer create",
    body: { id: input.appUserId },
    tolerateStatuses: [409],
  });

  await postJson({
    fetchImpl,
    path: "/v1/receipts",
    apiKey: stripePublicKey,
    operation: "receipt post",
    headers: { "X-Platform": "stripe" },
    body: {
      app_user_id: input.appUserId,
      fetch_token: input.subscriptionId,
    },
  });
}
