import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  createRevenueCatPurchases,
  type EngineClient,
  LEGAL_TERMS_VERSION,
  PurchaseProviderStalledError,
  type RevenueCatBackend,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  listEngineUserOrganizations,
  loginViaEngine,
  registerViaEngine,
  syncEngineOrgReadModelOnce,
} from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import invariant from "invariant";
import type { PropsWithChildren } from "react";
import { createTestSyncNetwork } from "../../../../test/helpers/engine/testSyncNetwork";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../../test/helpers/engineIntegrationHarness";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
  wsUrl,
} from "../../../../test/helpers/msw/server";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import * as IdentityProvider from "../../../providers/identity/IdentityProvider";
import { LogProvider } from "../../../providers/logging/LogProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import {
  type BillingActionScope,
  type BillingActionState,
  emptyActionState,
  type UpdateActionState,
} from "../billing/billingActionScope";
import { useRestoreOrganizationWiring } from "../billing/useRestoreOrganizationWiring";
import { useNativeSubscriptionMove } from "../hooks/useNativeSubscriptionMove";
import type { usePurgedOrganizationRecovery } from "../hooks/usePurgedOrganizationRecovery";
import { ORG_MANAGER_LABELS } from "../labels";

const API_BASE_URL = "http://localhost:3001";
const REVENUECAT_ORIGIN = "https://api.revenuecat.com";

type RecoveryStub = ReturnType<typeof usePurgedOrganizationRecovery>;

const spies: Array<{ mockRestore: () => void }> = [];
const cleanups: Array<() => Promise<void> | void> = [];
const RC_ENV = [
  ["REVENUECAT_PROJECT_ID", "proj_test"],
  ["REVENUECAT_V2_SECRET_KEY", "sk_test"],
] as const;

const RC_SUBSCRIPTION_BASE = {
  environment: "production",
  gives_access: true,
  product_id: "prod_solo",
  status: "active",
  store: "play_store",
};

function stubRevenueCatFetch(
  subscriptions: () => ReadonlyArray<string>,
  failNext: { status: number | null } = { status: null },
) {
  for (const [key, value] of RC_ENV) {
    const prev: unknown = Reflect.get(process.env, key);
    Reflect.set(process.env, key, value);
    cleanups.push(() => {
      if (typeof prev === "string") Reflect.set(process.env, key, prev);
      else Reflect.deleteProperty(process.env, key);
    });
  }
  const realFetch = globalThis.fetch;
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.startsWith(REVENUECAT_ORIGIN)) return realFetch(input, init);
      if (failNext.status !== null) {
        const status = failNext.status;
        failNext.status = null;
        return Response.json({ error: "rc_outage" }, { status });
      }
      if (url.includes("/products/")) {
        return Response.json({ store_identifier: "sync_solo_monthly:monthly" });
      }
      const period = {
        current_period_ends_at: "2030-02-01T00:00:00Z",
        current_period_starts_at: "2030-01-01T00:00:00Z",
      };
      return Response.json({
        items: subscriptions().map((id) => ({
          ...RC_SUBSCRIPTION_BASE,
          ...period,
          store_subscription_identifier: id,
        })),
      });
    }) as typeof fetch),
  );
}

afterEach(async () => {
  cleanup();
  while (spies.length > 0) spies.pop()?.mockRestore();
  while (cleanups.length > 0) await cleanups.pop()?.();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function proxiedOrgCreates() {
  return listProxiedApiRequests().filter(
    (req) =>
      req.method === "POST" && new URL(req.url).pathname === "/organizations",
  );
}

async function openSignedInUser(options?: {
  readonly rewriteResponse?: (
    request: Request,
    response: Response,
  ) => Promise<Response>;
}): Promise<{
  readonly client: EngineClient;
  readonly personalOrgId: string;
  readonly tearleads: Tearleads;
  readonly userId: string;
}> {
  useTestApiAppHandlers(
    options?.rewriteResponse
      ? { rewriteResponse: options.rewriteResponse }
      : undefined,
  );
  const client = await openEngineClientForTest({
    syncNetwork: createTestSyncNetwork(wsUrl),
  });
  const tearleads = await createTestTearleads();
  cleanups.push(async () => {
    await client.close();
    tearleads.dispose();
  });
  const regOptions = {
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    deviceDescriptor: { os: "test", platform: "desktop" as const },
  };
  const registered = await registerViaEngine(
    client,
    tearleads,
    API_BASE_URL,
    regOptions,
  );
  invariant(
    registered !== null && "challenge" in registered,
    "expected registration",
  );
  const loggedIn = await loginViaEngine(client, tearleads, API_BASE_URL, {
    challengeHex: registered.challenge,
  });
  invariant(loggedIn, "expected login");
  const { organizationId: personalOrgId, userId } = tearleads.session;
  invariant(personalOrgId && userId, "expected signed-in session");
  return { client, personalOrgId, tearleads, userId };
}

function makePurchases(options: {
  readonly boundOrgIds: string[];
  readonly failNextBind?: { value: boolean };
}) {
  const backend: RevenueCatBackend = {
    configure: () => Promise.resolve(),
    getCurrentPackages: () => Promise.resolve([]),
    getCustomerInfo: () => Promise.resolve({ activeEntitlementIds: ["sync"] }),
    logIn: () => Promise.resolve(),
    logOut: () => Promise.resolve(),
    purchasePackage: () => Promise.resolve({ activeEntitlementIds: ["sync"] }),
    restorePurchases: () => Promise.resolve({ activeEntitlementIds: ["sync"] }),
    setAttributes: async (attrs) => {
      if (options.failNextBind?.value) {
        options.failNextBind.value = false;
        throw new PurchaseProviderStalledError();
      }
      const orgId: unknown = Reflect.get(attrs, "orgId");
      if (typeof orgId === "string") {
        options.boundOrgIds.push(orgId);
      }
    },
  };
  return createRevenueCatPurchases(backend, {
    apiKey: "goog_test",
    nativeStore: "play_store",
    restorePurchasesUsesCheckoutTimeout: false,
    syncEntitlementId: "sync",
  });
}

function renderWiredMove(input: {
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly persistSession: () => Promise<boolean>;
  readonly purchases: ReturnType<typeof createRevenueCatPurchases>;
  readonly recovery?: Partial<RecoveryStub>;
  readonly tearleads: Tearleads;
  readonly userId: string;
}) {
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      input.client,
    ),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(input.tearleads),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      persistSession: input.persistSession,
    } as ReturnType<typeof IdentityProvider.useIdentity>),
  );
  const scope: BillingActionScope = {
    generation: 1,
    organizationId: input.organizationId,
    userId: input.userId,
  };
  const scopeRef = { current: scope };
  let state: BillingActionState = emptyActionState(scope);
  const updateActionState: UpdateActionState = (_scope, update) => {
    state = update(state);
  };
  const recovery = {
    active: false,
    finalize: () => Promise.resolve(true),
    replacement: null,
    ...input.recovery,
  } as RecoveryStub;
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: API_BASE_URL,
    wsUrl,
  });
  const view = renderHook(
    () => {
      const wiring = useRestoreOrganizationWiring(
        input.organizationId,
        recovery,
      );
      return useNativeSubscriptionMove({
        ...wiring,
        currentScope: scope,
        nativePurchaseAllowed: true,
        purchases: input.purchases,
        scopeRef,
        updateActionState,
        userId: input.userId,
      });
    },
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <AppHostConfigProvider value={hostConfig}>
          <LogProvider>{children}</LogProvider>
        </AppHostConfigProvider>
      ),
    },
  );
  const trigger = async () => {
    act(() => view.result.current.request());
    act(() => view.result.current.confirm());
    await waitFor(() => expect(state.busy).toBeNull(), { timeout: 15_000 });
  };
  return { scopeRef, state: () => state, trigger, view };
}

test("restores a store subscription through useRestoreOrganizationWiring and starts fresh on a later restore", async () => {
  let subId = "GPA.restore-happy-1";
  stubRevenueCatFetch(() => [subId]);
  const { client, personalOrgId, tearleads, userId } = await openSignedInUser();
  const boundOrgIds: string[] = [];
  const flow = renderWiredMove({
    client,
    organizationId: personalOrgId,
    persistSession: () => Promise.resolve(true),
    purchases: makePurchases({ boundOrgIds }),
    tearleads,
    userId,
  });

  await flow.trigger();
  expect(flow.state().actionError).toBeNull();
  const firstRestoredOrgId = tearleads.session.organizationId;
  invariant(firstRestoredOrgId, "expected first restored organization id");
  expect(firstRestoredOrgId).not.toBe(personalOrgId);
  expect(boundOrgIds).toEqual([firstRestoredOrgId]);

  const orgCreates = proxiedOrgCreates();
  expect(orgCreates).toHaveLength(1);
  const firstCreate = orgCreates[0];
  invariant(
    firstCreate?.requestBody,
    "expected first organization creation request",
  );
  expect(JSON.parse(firstCreate.requestBody)).toMatchObject({
    nativeSubscriptionRestore: true,
    organizationId: firstRestoredOrgId,
  });

  // A subsequent restore after completion starts a brand-new organization.
  tearleads.session.setContext({ organizationId: personalOrgId });
  subId = "GPA.restore-happy-2";
  await flow.trigger();
  expect(flow.state().actionError).toBeNull();
  const secondRestoredOrgId = tearleads.session.organizationId;
  invariant(secondRestoredOrgId, "expected second restored organization id");
  expect(secondRestoredOrgId).not.toBe(personalOrgId);
  expect(secondRestoredOrgId).not.toBe(firstRestoredOrgId);
  expect(boundOrgIds).toEqual([firstRestoredOrgId, secondRestoredOrgId]);
}, 30_000);

test("recovers across a stop after every step without creating a second organization", async () => {
  const rcFault = { status: null as number | null };
  stubRevenueCatFetch(() => ["GPA.restore-stop-every-step"], rcFault);
  let dropFirstCreateAnswer = true;
  const { client, personalOrgId, tearleads, userId } = await openSignedInUser({
    rewriteResponse: async (request, response) => {
      if (
        dropFirstCreateAnswer &&
        request.method === "POST" &&
        new URL(request.url).pathname === "/organizations" &&
        response.status === 200
      ) {
        dropFirstCreateAnswer = false;
        return new Response(JSON.stringify({ error: "answer lost" }), {
          headers: { "Content-Type": "application/json" },
          status: 503,
        });
      }
      return response;
    },
  });
  const boundOrgIds: string[] = [];
  const failNextBind = { value: false };
  let allowPersist = false;
  const flow = renderWiredMove({
    client,
    organizationId: personalOrgId,
    persistSession: () => Promise.resolve(allowPersist),
    purchases: makePurchases({ boundOrgIds, failNextBind }),
    tearleads,
    userId,
  });

  // Step 1: Server commits POST /organizations, answer is lost (503).
  await flow.trigger();
  expect(flow.state().actionError).toBe(
    ORG_MANAGER_LABELS.failedRestorePurchases,
  );
  expect(tearleads.session.organizationId).toBe(personalOrgId);

  // Step 2: Retry replays the same org; claim fails 503 (RevenueCat outage).
  rcFault.status = 503;
  await flow.trigger();
  expect(flow.state().actionError).toBe(ORG_MANAGER_LABELS.nativeClaimPending);
  expect(boundOrgIds).toEqual([]);

  // Step 3: Retry replays same org; claim succeeds, binding stalls.
  failNextBind.value = true;
  await flow.trigger();
  expect(flow.state().actionError).toBe(
    ORG_MANAGER_LABELS.billingProviderStalled,
  );

  // Step 4: Retry replays same org; claim is idempotent 200, bind succeeds,
  // session persistence fails so completion must NOT remove the attempt.
  await flow.trigger();
  expect(flow.state().actionError).toBe(
    ORG_MANAGER_LABELS.failedRestorePurchases,
  );
  const restoredOrgId = boundOrgIds[0];
  invariant(restoredOrgId, "expected bound restored organization");

  // Step 5: Retry from personal org completes activation & removes attempt.
  tearleads.session.setContext({ organizationId: personalOrgId });
  allowPersist = true;
  await flow.trigger();
  expect(flow.state().actionError).toBeNull();
  expect(tearleads.session.organizationId).toBe(restoredOrgId);

  // Server has ONLY the personal org plus ONE restored org across all 5 tries.
  const memberships = await listEngineUserOrganizations(client);
  expect(memberships.map((m) => m.organizationId).sort()).toEqual(
    [personalOrgId, restoredOrgId].sort(),
  );

  // Because Step 1 lost the initial create response, local bootstrap skipped
  // priming on replay; normal org read-model sync still hydrates the org cleanly.
  await syncEngineOrgReadModelOnce(client, restoredOrgId, userId);
  const readModel = await client.dispatch({
    method: "getOrgReadModel",
    organizationId: restoredOrgId,
  });
  expect(readModel.kind).toBe("orgReadModel");
  if (readModel.kind === "orgReadModel") {
    expect(readModel.readModel?.organizationId).toBe(restoredOrgId);
  }
}, 45_000);

test("surfaces conflict guidance when claim fails permanently and keeps one destination org", async () => {
  // Two active subscriptions trigger a 409 ambiguous-receipt conflict on the real API.
  stubRevenueCatFetch(() => ["GPA.ambiguous-1", "GPA.ambiguous-2"]);
  const { client, personalOrgId, tearleads, userId } = await openSignedInUser();
  const flow = renderWiredMove({
    client,
    organizationId: personalOrgId,
    persistSession: () => Promise.resolve(true),
    purchases: makePurchases({ boundOrgIds: [] }),
    tearleads,
    userId,
  });

  await flow.trigger();
  expect(flow.state().actionError).toBe(ORG_MANAGER_LABELS.nativeClaimConflict);
  expect(tearleads.session.organizationId).toBe(personalOrgId);

  // Retrying while still conflicted reuses the same destination org (no second org).
  await flow.trigger();
  expect(flow.state().actionError).toBe(ORG_MANAGER_LABELS.nativeClaimConflict);
  const memberships = await listEngineUserOrganizations(client);
  expect(memberships).toHaveLength(2);
}, 30_000);

test("purged organization recovery uses its existing replacement without creating a restore org", async () => {
  stubRevenueCatFetch(() => ["GPA.purged-move"]);
  const { client, personalOrgId, tearleads, userId } = await openSignedInUser();
  const replacement = {
    containerId: "replacement-root",
    organizationId: personalOrgId,
  };
  const finalize = mock(() => Promise.resolve(true));
  const claim = spyOn(tearleads.organizations, "claimNativeSubscription");
  const flow = renderWiredMove({
    client,
    organizationId: personalOrgId,
    persistSession: () => Promise.resolve(true),
    purchases: makePurchases({ boundOrgIds: [] }),
    recovery: { active: true, finalize, replacement },
    tearleads,
    userId,
  });
  // Purged replacement claims against the replacement org id directly; here we
  // verify no POST /organizations is issued by store-restore wiring.
  await flow.trigger();
  expect(proxiedOrgCreates()).toHaveLength(0);
  expect(claim).not.toHaveBeenCalled();
  // The real API returns 409 for claiming a non-restore personal org; check the
  // replacement short-circuit directly through useRestoreOrganizationWiring too.
  const wiringHook = renderHook(() =>
    useRestoreOrganizationWiring(personalOrgId, {
      active: true,
      finalize,
      replacement,
    } as unknown as RecoveryStub),
  );
  expect(await wiringHook.result.current.createRestoreOrganization()).toEqual(
    replacement,
  );
  expect(
    await wiringHook.result.current.completeRestoreOrganization(
      replacement.organizationId,
    ),
  ).toBe(true);
  await wiringHook.result.current.activateRestoredOrganization(replacement);
  expect(finalize).toHaveBeenCalledTimes(1);
}, 30_000);
