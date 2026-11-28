/** Minimal outbound RevenueCat REST API v2 client. */

import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import { z } from "zod";
import {
  providerFieldSchema,
  providerStringSchema,
  readProviderField,
  readProviderObject,
  readProviderString,
} from "./providerPayloadSchema";
import {
  allowsRevenueCatSandboxEvents,
  isSafeRevenueCatManagementUrl,
  parseSafeRevenueCatNextPageCursor,
  REVENUECAT_API_ORIGIN,
  type RevenueCatNextPageCursor,
  readRevenueCatV2Credentials,
} from "./revenueCatConfig";

/** Fail soft rather than hang if RevenueCat stalls mid-request. */
const REQUEST_TIMEOUT_MS = 5000;
/** Bound pagination — a sync customer has one or two subscriptions, never many. */
const MAX_SUBSCRIPTION_PAGES = 10;

export interface RevenueCatApiDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

/** The org's stored provider IDs for matching one subscription per org. */
interface OrganizationSubscriptionRef {
  readonly subscriptionId: string | null;
  readonly transactionId: string | null;
}

interface ResolvedSubscription {
  readonly customerId: string | null;
  readonly currentPeriodEndsAt: Date | null;
  readonly currentPeriodStartsAt: Date | null;
  readonly environment: string | null;
  readonly givesAccess: boolean;
  readonly id: string | null;
  readonly managementUrl: string | null;
  readonly productResourceId: string | null;
  readonly store: string | null;
  readonly storeIdentifier: string | null;
}

export interface ActiveNativeSubscription {
  readonly currentPeriodEndsAt: Date | null;
  readonly currentPeriodStartsAt: Date | null;
  readonly productId: string;
  readonly store: NativeSubscriptionStore;
  readonly subscriptionId: string;
}

type ActiveNativeSubscriptionResult =
  | { readonly kind: "found"; readonly subscription: ActiveNativeSubscription }
  | { readonly kind: "customer_not_found" }
  | { readonly kind: "not_found" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unavailable" };

interface CustomerSubscriptionsResult {
  readonly complete: boolean;
  readonly customerMissing: boolean;
  readonly subscriptions: ResolvedSubscription[];
}

/** One RevenueCat v2 subscription object; fields are parsed independently. */
const subscriptionFieldsSchema = z.looseObject({
  current_period_ends_at: providerFieldSchema,
  current_period_starts_at: providerFieldSchema,
  customer_id: providerFieldSchema,
  environment: providerFieldSchema,
  gives_access: providerFieldSchema,
  id: providerFieldSchema,
  management_url: providerFieldSchema,
  product_id: providerFieldSchema,
  store: providerFieldSchema,
  store_subscription_identifier: providerFieldSchema,
});

/** A list page's items and cursor are read independently. */
const subscriptionPageItemsSchema = z.looseObject({
  items: z.array(z.unknown()),
});

/** An empty cursor, like a missing one, ends pagination. */
const subscriptionPageCursorSchema = z.looseObject({ next_page: z.string() });

const productStoreIdentifierSchema = z.looseObject({
  store_identifier: providerStringSchema,
});

function readDate(value: unknown): Date | null {
  const text = readProviderField(z.string(), value);
  if (text === null) return null;
  const milliseconds = Date.parse(text);
  return Number.isNaN(milliseconds) ? null : new Date(milliseconds);
}

function readSafeManagementUrl(value: unknown): string | null {
  const raw = readProviderString(value);
  return raw !== null && isSafeRevenueCatManagementUrl(raw) ? raw : null;
}

function readSafeNextPageCursor(value: unknown): RevenueCatNextPageCursor {
  return parseSafeRevenueCatNextPageCursor(
    readProviderField(subscriptionPageCursorSchema, value)?.next_page,
  );
}

function isAllowedRevenueCatEnvironment(
  environment: string | null,
  allowSandbox: boolean,
): boolean {
  return allowSandbox || environment?.toLowerCase() === "production";
}

function readSubscription(item: unknown): ResolvedSubscription {
  const subscription = readProviderObject(subscriptionFieldsSchema, item);
  return {
    customerId: readProviderString(subscription.customer_id),
    currentPeriodEndsAt: readDate(subscription.current_period_ends_at),
    currentPeriodStartsAt: readDate(subscription.current_period_starts_at),
    environment: readProviderString(subscription.environment),
    givesAccess:
      readProviderField(z.literal(true), subscription.gives_access) === true,
    id: readProviderString(subscription.id),
    managementUrl: readSafeManagementUrl(subscription.management_url),
    productResourceId: readProviderString(subscription.product_id),
    store: readProviderString(subscription.store),
    storeIdentifier: readProviderString(
      subscription.store_subscription_identifier,
    ),
  };
}

type PlayReplacementVerificationResult =
  | { readonly kind: "verified" }
  | { readonly kind: "distinct" }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable" };

async function searchSubscriptionsByStoreIdentifier(input: {
  readonly fetchImpl: typeof fetch;
  readonly identifier: string;
  readonly projectId: string;
  readonly secretKey: string;
}): Promise<{
  readonly complete: boolean;
  readonly items: ResolvedSubscription[];
}> {
  const headers = {
    Authorization: `Bearer ${input.secretKey}`,
    Accept: "application/json",
  };
  let path =
    `/v2/projects/${encodeURIComponent(input.projectId)}/subscriptions` +
    `?store_subscription_identifier=${encodeURIComponent(input.identifier)}` +
    "&include_scheduled=true";
  const items: ResolvedSubscription[] = [];
  const { fetchImpl } = input;
  for (let page = 0; page < MAX_SUBSCRIPTION_PAGES; page++) {
    const response = await fetchImpl(`${REVENUECAT_API_ORIGIN}${path}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status !== 404) {
        console.error(
          `RevenueCat subscription identifier lookup failed with status ${response.status}`,
        );
      }
      return { complete: response.status === 404 && page === 0, items };
    }
    const parsed = parseSubscriptionPage(await response.json());
    items.push(...parsed.subscriptions);
    if (parsed.nextPage.kind === "invalid") return { complete: false, items };
    if (parsed.nextPage.kind === "done") return { complete: true, items };
    path = parsed.nextPage.path;
  }
  return { complete: false, items };
}

/** Confirms that two Play order identifiers belong to one RevenueCat subscription. */
export async function verifyRevenueCatPlaySubscriptionReplacement(
  input: {
    readonly appUserId: string;
    readonly predecessorSubscriptionId: string;
    readonly productId: string;
    readonly replacementSubscriptionId: string;
  },
  deps: RevenueCatApiDeps = {},
): Promise<PlayReplacementVerificationResult> {
  const env = deps.env ?? process.env;
  const credentials = readRevenueCatV2Credentials(env);
  if (!credentials) return { kind: "unavailable" };
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const [predecessor, replacement] = await Promise.all([
      searchSubscriptionsByStoreIdentifier({
        fetchImpl,
        identifier: input.predecessorSubscriptionId,
        ...credentials,
      }),
      searchSubscriptionsByStoreIdentifier({
        fetchImpl,
        identifier: input.replacementSubscriptionId,
        ...credentials,
      }),
    ]);
    if (!predecessor.complete || !replacement.complete) {
      return { kind: "unavailable" };
    }
    const previous = predecessor.items[0];
    const current = replacement.items[0];
    const allowSandbox = allowsRevenueCatSandboxEvents(env);
    if (
      predecessor.items.length === 1 &&
      replacement.items.length === 1 &&
      previous?.id &&
      current?.id &&
      previous.id !== current.id
    ) {
      return { kind: "distinct" };
    }
    if (
      predecessor.items.length !== 1 ||
      replacement.items.length !== 1 ||
      !previous?.id ||
      previous.id !== current?.id ||
      previous.customerId !== input.appUserId ||
      current.customerId !== input.appUserId ||
      previous.store?.toLowerCase() !== "play_store" ||
      current.store?.toLowerCase() !== "play_store" ||
      !current.givesAccess ||
      !isAllowedRevenueCatEnvironment(current.environment, allowSandbox) ||
      !current.productResourceId
    ) {
      return { kind: "not_found" };
    }
    const productId = await fetchProductStoreIdentifier({
      fetchImpl,
      productResourceId: current.productResourceId,
      projectId: credentials.projectId,
      secretKey: credentials.secretKey,
    });
    return productId === input.productId
      ? { kind: "verified" }
      : productId === null
        ? { kind: "unavailable" }
        : { kind: "not_found" };
  } catch (error) {
    console.error("RevenueCat Play replacement lookup errored:", error);
    return { kind: "unavailable" };
  }
}

function subscriptionMatchesStore(
  subscription: ResolvedSubscription,
  store: NativeSubscriptionStore,
): boolean {
  return subscription.store?.toLowerCase() === store;
}

function isActiveSubscription(subscription: ResolvedSubscription): boolean {
  return subscription.givesAccess;
}

async function fetchProductStoreIdentifier(input: {
  readonly fetchImpl: typeof fetch;
  readonly productResourceId: string;
  readonly projectId: string;
  readonly secretKey: string;
}): Promise<string | null> {
  // Called without a receiver, for the same Workers reason as above.
  const { fetchImpl } = input;
  const response = await fetchImpl(
    `${REVENUECAT_API_ORIGIN}/v2/projects/${encodeURIComponent(input.projectId)}` +
      `/products/${encodeURIComponent(input.productResourceId)}`,
    {
      headers: {
        Authorization: `Bearer ${input.secretKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) return null;
  const body: unknown = await response.json();
  return (
    readProviderField(productStoreIdentifierSchema, body)?.store_identifier ??
    null
  );
}

/** Extracts the subscriptions and the next-page path from one list response. */
function parseSubscriptionPage(body: unknown): {
  subscriptions: ResolvedSubscription[];
  nextPage: RevenueCatNextPageCursor;
} {
  return {
    subscriptions:
      readProviderField(subscriptionPageItemsSchema, body)?.items.map(
        readSubscription,
      ) ?? [],
    nextPage: readSafeNextPageCursor(body),
  };
}

/**
 * Chooses the management URL for this org's subscription by exact stored id,
 * falling back to the sole access-giving subscription only on a complete list
 * when no id is stored.
 */
function pickManagementUrl(
  subscriptions: readonly ResolvedSubscription[],
  ref: OrganizationSubscriptionRef,
  complete: boolean,
): string | null {
  const storeIds = [ref.subscriptionId, ref.transactionId].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  if (storeIds.length > 0) {
    const matched = subscriptions.find(
      (subscription) =>
        subscription.storeIdentifier !== null &&
        storeIds.includes(subscription.storeIdentifier),
    );
    return matched ? matched.managementUrl : null;
  }
  if (!complete) {
    return null;
  }
  const accessGiving = subscriptions.filter(
    (subscription) => subscription.givesAccess,
  );
  return accessGiving.length === 1
    ? (accessGiving[0]?.managementUrl ?? null)
    : null;
}

/** Fetches every bounded subscription page for a customer. */
async function fetchCustomerSubscriptions(
  appUserId: string,
  projectId: string,
  secretKey: string,
  fetchImpl: typeof fetch,
): Promise<CustomerSubscriptionsResult> {
  const headers = {
    Authorization: `Bearer ${secretKey}`,
    Accept: "application/json",
  };
  let path =
    `/v2/projects/${encodeURIComponent(projectId)}` +
    `/customers/${encodeURIComponent(appUserId)}/subscriptions`;
  const subscriptions: ResolvedSubscription[] = [];

  for (let page = 0; page < MAX_SUBSCRIPTION_PAGES; page++) {
    const response = await fetchImpl(`${REVENUECAT_API_ORIGIN}${path}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status !== 404) {
        console.error(
          `RevenueCat customer subscription lookup failed with status ${response.status}`,
        );
      }
      return {
        subscriptions,
        complete: response.status === 404 && page === 0,
        customerMissing: response.status === 404 && page === 0,
      };
    }
    const parsed = parseSubscriptionPage(await response.json());
    subscriptions.push(...parsed.subscriptions);
    if (parsed.nextPage.kind === "invalid") {
      return { subscriptions, complete: false, customerMissing: false };
    }
    if (parsed.nextPage.kind === "done") {
      return { subscriptions, complete: true, customerMissing: false };
    }
    path = parsed.nextPage.path;
  }
  return { subscriptions, complete: false, customerMissing: false };
}

/** Fetches the org's RevenueCat management URL, degrading softly to null. */
export async function fetchRevenueCatManagementUrl(
  appUserId: string,
  ref: OrganizationSubscriptionRef,
  deps: RevenueCatApiDeps = {},
): Promise<string | null> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const credentials = readRevenueCatV2Credentials(env);
  if (!credentials) {
    return null;
  }
  const { secretKey, projectId } = credentials;

  try {
    const { subscriptions, complete } = await fetchCustomerSubscriptions(
      appUserId,
      projectId,
      secretKey,
      fetchImpl,
    );
    return pickManagementUrl(subscriptions, ref, complete);
  } catch (error) {
    console.error("RevenueCat management URL lookup errored:", error);
    return null;
  }
}

/**
 * Resolves the one active native subscription owned by a RevenueCat App User ID
 * across one store or a set of candidate stores in a single customer list fetch.
 */
export async function fetchActiveRevenueCatNativeSubscription(
  appUserId: string,
  store: NativeSubscriptionStore | readonly NativeSubscriptionStore[],
  deps: RevenueCatApiDeps = {},
): Promise<ActiveNativeSubscriptionResult> {
  const env = deps.env ?? process.env;
  const allowSandbox = allowsRevenueCatSandboxEvents(env);
  const requestedStores: readonly NativeSubscriptionStore[] =
    typeof store === "string" ? [store] : store;
  const candidateStores = requestedStores.filter(
    (candidate) => candidate !== "test_store" || allowSandbox,
  );
  if (candidateStores.length === 0) {
    return { kind: "not_found" };
  }
  const credentials = readRevenueCatV2Credentials(env);
  if (!credentials) return { kind: "unavailable" };
  const fetchImpl = deps.fetchImpl ?? fetch;

  try {
    const result = await fetchCustomerSubscriptions(
      appUserId,
      credentials.projectId,
      credentials.secretKey,
      fetchImpl,
    );
    if (result.customerMissing) return { kind: "customer_not_found" };
    if (!result.complete) return { kind: "unavailable" };
    const matched = result.subscriptions.flatMap((sub) => {
      if (
        !isActiveSubscription(sub) ||
        !isAllowedRevenueCatEnvironment(sub.environment, allowSandbox)
      ) {
        return [];
      }
      const matchedStore = candidateStores.find((c) =>
        subscriptionMatchesStore(sub, c),
      );
      return matchedStore ? [{ store: matchedStore, subscription: sub }] : [];
    });
    if (matched.length === 0) return { kind: "not_found" };
    if (matched.length > 1) return { kind: "ambiguous" };
    const found = matched[0];
    const sub = found?.subscription;
    if (!found || !sub?.productResourceId || !sub.storeIdentifier) {
      return { kind: "unavailable" };
    }
    const productId = await fetchProductStoreIdentifier({
      fetchImpl,
      productResourceId: sub.productResourceId,
      projectId: credentials.projectId,
      secretKey: credentials.secretKey,
    });
    if (!productId) return { kind: "unavailable" };
    return {
      kind: "found",
      subscription: {
        currentPeriodEndsAt: sub.currentPeriodEndsAt,
        currentPeriodStartsAt: sub.currentPeriodStartsAt,
        productId,
        store: found.store,
        subscriptionId: sub.storeIdentifier,
      },
    };
  } catch (error) {
    console.error("RevenueCat active subscription lookup errored:", error);
    return { kind: "unavailable" };
  }
}
