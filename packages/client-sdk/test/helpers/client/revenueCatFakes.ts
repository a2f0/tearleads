import {
  createRevenueCatPurchases,
  type RevenueCatBackend,
  type RevenueCatPurchasesConfig,
} from "../../../src/client/billing/purchases";
import { createRevenueCatIdentityCoordinator } from "../../../src/client/billing/revenueCatIdentity";

export interface RecordingBackend extends RevenueCatBackend {
  readonly calls: string[];
}

/**
 * Recording RevenueCat backend fake for the identity-coordinator tests. Every
 * identity-relevant call is appended to `calls`; individual methods are
 * reassigned by tests that need to pace or fail an operation.
 */
export function createRecordingBackend(): RecordingBackend {
  const calls: string[] = [];
  return {
    calls,
    async configure(input) {
      calls.push(`configure:${input.appUserId ?? "anonymous"}`);
    },
    async logIn(input) {
      calls.push(`login:${input.appUserId}`);
    },
    async logOut() {
      calls.push("logout");
    },
    async setAttributes() {},
    async getCurrentPackages() {
      return [];
    },
    async purchasePackage() {
      return { activeEntitlementIds: [] };
    },
    async getCustomerInfo() {
      return { activeEntitlementIds: [] };
    },
    async restorePurchases() {
      return { activeEntitlementIds: [] };
    },
  };
}

export function createDeferred() {
  let resolve = () => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<void>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, reject, resolve };
}

export function createGate() {
  const started = createDeferred();
  const release = createDeferred();
  return {
    started,
    release,
    async wait(): Promise<void> {
      started.resolve();
      await release.promise;
    },
  };
}

export function flushMacrotask(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function neverSettles<T = never>(): Promise<T> {
  return new Promise<T>(() => {});
}

export function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

export function createCoordinator(
  backend: RevenueCatBackend,
  timeoutMs = 1_000,
  checkoutSettlementTimeoutMs = 1_000,
) {
  return createRevenueCatIdentityCoordinator({
    apiKey: "key",
    backend,
    checkoutSettlementTimeoutMs,
    timeoutMs,
  });
}

export function runNoopRead(
  identity: ReturnType<typeof createCoordinator>,
  operationName: string,
  options: { readonly requiresKnownIdentity?: boolean } = {},
) {
  return identity.runProviderOperation({
    operation: async () => undefined,
    operationName,
    ...options,
  });
}

export function pauseLogin(
  backend: RecordingBackend,
  options: {
    readonly matchUserId?: string;
    readonly recordCall?: boolean;
  } = {},
) {
  const { matchUserId, recordCall = true } = options;
  const gate = createGate();
  backend.logIn = async ({ appUserId }) => {
    if (recordCall) backend.calls.push(`login:${appUserId}`);
    if (matchUserId === undefined || appUserId === matchUserId) {
      await gate.wait();
    }
  };
  return gate;
}

export async function startGatedCheckout(
  options: {
    readonly abortSignal?: AbortSignal;
    readonly backend?: RecordingBackend;
    readonly checkoutSettlementTimeoutMs?: number;
    readonly result?: string;
    readonly timeoutMs?: number;
    readonly userId?: string;
  } = {},
) {
  const backend = options.backend ?? createRecordingBackend();
  const checkout = createGate();
  const identity = createCoordinator(
    backend,
    options.timeoutMs,
    options.checkoutSettlementTimeoutMs,
  );
  await identity.identify(options.userId ?? "user-1");
  const purchasing = identity.runCheckout({
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    operation: async () => {
      await checkout.wait();
      return options.result;
    },
  });
  await checkout.started.promise;
  return { backend, checkout, identity, purchasing };
}

export function createTestPurchases(
  backend: RevenueCatBackend,
  overrides: Partial<RevenueCatPurchasesConfig> = {},
) {
  return createRevenueCatPurchases(backend, {
    apiKey: "key",
    nativeStore: "play_store",
    restorePurchasesUsesCheckoutTimeout: true,
    syncEntitlementId: "sync",
    ...overrides,
  });
}
