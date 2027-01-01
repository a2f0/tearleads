import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as authSession from "../auth/engineAuthSessionHelpers";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import * as billing from "./engineOrgBilling";
import { createEngineOrgManagerActions } from "./engineOrgManagerActions";
import {
  getCachedEngineUserOrganizations,
  listEngineUserOrganizations,
  refreshEngineUserOrganizations,
  setEngineOrgSyncPause,
  subscribeEngineOrgSyncPauses,
  subscribeEngineUserOrganizations,
} from "./engineOrgQueries";
import { listEnginePendingBlobDeletions } from "./enginePendingBlobDeletions";

afterEach(() => {
  mock.restore();
});

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const API = "https://api.test";
type Answer = Readonly<Record<string, unknown>>;

/** The steps of a request to an API that answers with `answer`, or refuses with it. */
function recordRequests(answer: Answer | Error) {
  const steps: unknown[] = [];
  const request = async (_client: EngineClient, input: unknown) => {
    steps.push(input);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    request,
  );
  spyOn(remoteWorkflow, "runEngineRemoteBillingWorkflow").mockImplementation(
    request,
  );
  spyOn(authSession, "ensureAuthenticatedEngineSyncSession").mockImplementation(
    async (_client, apiBaseUrl) => {
      await Bun.sleep(1);
      steps.push(`signed in to ${apiBaseUrl}`);
    },
  );
  return steps;
}

function signedIn(organizationId: string | null = ORGANIZATION_ID): Tearleads {
  return {
    runtime: {
      input: () => ({
        auth: { isAuthenticated: true, organizationId, userId: "user-1" },
      }),
    },
    session: { organizationId: null, userId: null },
  } as unknown as Tearleads;
}

function engineAnswering(answers: Readonly<Record<string, unknown>> = {}) {
  const methods: string[] = [];
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      methods.push(command.method);
      return answers[command.method] ?? { kind: "none" };
    },
  } as unknown as EngineClient;
  return { client, methods };
}

const refusal = (status: number | null, errorCode?: string) =>
  new remoteWorkflow.EngineRemoteWorkflowError("refused", {
    ...(errorCode ? { errorCode } : {}),
    ...(status === null ? {} : { status }),
    operation: "billing",
  });

describe("billing requests", () => {
  const STATUS = {
    activeMemberCount: 1,
    assignedSeatCount: 1,
    assignedUserIds: ["user-1"],
    canCancelDirectly: false,
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    currentUserHasSyncSeat: true,
    disabledAt: null,
    organizationId: ORGANIZATION_ID,
    pendingSeatCount: null,
    provider: null,
    purgeAfter: null,
    seatCount: 1,
    status: "active",
    subscriptionSource: null,
    trialEndsAt: null,
  };
  const HISTORY = { entries: [], organizationId: ORGANIZATION_ID };
  const { client } = engineAnswering();

  test.each([
    ["getStatus", billing.loadEngineBilling, { billing: STATUS }, STATUS],
    ["startTrial", billing.startEngineTrial, { billing: STATUS }, STATUS],
    ["getHistory", billing.loadEngineBillingHistory, HISTORY, HISTORY],
    [
      "getManagementUrl",
      billing.loadEngineBillingManagementUrl,
      { managementUrl: "https://pay.test" },
      { managementUrl: "https://pay.test" },
    ],
    [
      "getStripeOptions",
      billing.loadEngineStripeCheckoutOptions,
      { options: [] },
      { options: [] },
    ],
    [
      "cancelStripeSubscription",
      billing.cancelEngineStripeSubscription,
      { cancelAt: 5 },
      { cancelAt: 5 },
    ],
  ])(
    "%s asks for the organization and gives the answer",
    async (action, request, answer, expected) => {
      const steps = recordRequests(answer);
      expect(await request(client, ORGANIZATION_ID)).toEqual(expected as never);
      expect(steps).toEqual([{ action, organizationId: ORGANIZATION_ID }]);
    },
  );

  test.each([
    [billing.loadEngineBilling, null],
    [billing.startEngineTrial, null],
    [billing.loadEngineBillingHistory, null],
    [billing.loadEngineBillingManagementUrl, { managementUrl: null }],
    [billing.loadEngineStripeCheckoutOptions, null],
    [billing.cancelEngineStripeSubscription, { cancelAt: null }],
  ])(
    "shows nothing of an answer it does not know (%#)",
    async (request, expected) => {
      recordRequests({ unknown: true });
      expect(await request(client, ORGANIZATION_ID)).toEqual(expected as never);
    },
  );

  test("signs in first when it is told how", async () => {
    const steps = recordRequests({ billing: STATUS });
    const tearleads = signedIn();
    await billing.loadEngineBilling(client, ORGANIZATION_ID, {
      apiBaseUrl: API,
      tearleads,
    });
    await billing.loadEngineBilling(client, ORGANIZATION_ID, { tearleads });
    const asked = { action: "getStatus", organizationId: ORGANIZATION_ID };
    expect(steps).toEqual([`signed in to ${API}`, asked, asked]);
  });

  test("a refusal carries the API's code and status", async () => {
    recordRequests(refusal(402, "billing_required"));
    await expect(
      billing.startEngineTrial(client, ORGANIZATION_ID),
    ).rejects.toMatchObject({
      code: "billing_required",
      message: "refused",
      status: 402,
    });
  });
});

describe("memberships and sync pauses", () => {
  const MEMBERSHIP = {
    isPersonalOrganizationOwner: false,
    leaveRequestedAt: null,
    organizationId: ORGANIZATION_ID,
    syncPaused: false,
  };
  const paused = (isPaused: boolean) => ({
    setOrgSyncPause: {
      kind: "orgSyncPauseUpdated",
      organizationId: ORGANIZATION_ID,
      paused: isPaused,
    },
  });

  test("signs in to list memberships only when it is told how", async () => {
    const steps = recordRequests({ memberships: [MEMBERSHIP, { bad: 1 }] });
    const { client } = engineAnswering();
    const tearleads = signedIn();
    expect(
      await listEngineUserOrganizations(client, {
        apiBaseUrl: API,
        tearleads,
      }),
    ).toEqual([MEMBERSHIP]);
    await listEngineUserOrganizations(client, { tearleads });
    const asked = { operation: "listUserOrganizations" };
    expect(steps).toEqual([`signed in to ${API}`, asked, asked]);
  });

  test("a refreshed list is kept and told", async () => {
    const { client } = engineAnswering();
    recordRequests({ memberships: [MEMBERSHIP] });
    const heard: unknown[] = [];
    subscribeEngineUserOrganizations(client, (list) => heard.push(list));
    await refreshEngineUserOrganizations(client);
    expect(heard).toEqual([[MEMBERSHIP]]);
    expect(getCachedEngineUserOrganizations(client)).toEqual([MEMBERSHIP]);
  });

  test("a pause is saved on the API and told to both kinds of listener", async () => {
    const { client, methods } = engineAnswering(paused(true));
    recordRequests({ memberships: [MEMBERSHIP] });
    await refreshEngineUserOrganizations(client);
    const now = { ...MEMBERSHIP, syncPaused: true };
    const steps = recordRequests({ membership: now });
    const heard: unknown[] = [];
    subscribeEngineOrgSyncPauses(client, () => heard.push("pauses"));
    subscribeEngineUserOrganizations(client, (list) => heard.push(list));

    expect(
      await setEngineOrgSyncPause(client, ORGANIZATION_ID, true, {
        apiBaseUrl: API,
        tearleads: signedIn(),
      }),
    ).toEqual({ membership: now, status: "updated" });
    expect(steps).toEqual([
      `signed in to ${API}`,
      {
        operation: "updateOrganizationMembership",
        organizationId: ORGANIZATION_ID,
        syncPaused: true,
      },
    ]);
    expect(heard).toEqual(["pauses", [now]]);
    expect(getCachedEngineUserOrganizations(client)).toEqual([now]);
    expect(methods).not.toContain("syncNow");
  });

  test("without a way to sign in, only this device changes, and it syncs again", async () => {
    const { client, methods } = engineAnswering(paused(false));
    const steps = recordRequests({});
    expect(
      await setEngineOrgSyncPause(client, ORGANIZATION_ID, false),
    ).toMatchObject({ status: "updated" });
    expect(steps).toEqual([]);
    expect(methods).toContain("syncNow");
  });

  test.each([
    [refusal(403), 403, "refused"],
    [refusal(null), null, "refused"],
    [new Error("offline"), null, "offline"],
  ])("a pause that fails says why (%#)", async (error, httpStatus, message) => {
    const { client } = engineAnswering(paused(true));
    recordRequests(error);
    expect(
      await setEngineOrgSyncPause(client, ORGANIZATION_ID, true, {
        apiBaseUrl: API,
        tearleads: signedIn(),
      }),
    ).toEqual({ httpStatus, message, status: "failed" });
  });

  test("a pause the engine did not save has failed", async () => {
    const { client } = engineAnswering();
    recordRequests({});
    expect(await setEngineOrgSyncPause(client, ORGANIZATION_ID, true)).toEqual({
      httpStatus: null,
      message: "Failed to update organization sync pause state.",
      status: "failed",
    });
  });
});

test("pending deletions are asked for once signed in", async () => {
  const page = { blobs: [], nextAfterId: null };
  const steps = recordRequests(page);
  const tearleads = {
    session: { captureSignIn: () => () => true },
  } as unknown as Tearleads;
  expect(
    await listEnginePendingBlobDeletions(
      engineAnswering().client,
      ORGANIZATION_ID,
      { limit: 5 },
      { apiBaseUrl: API, tearleads },
    ),
  ).toEqual({ data: page, ok: true });
  expect(steps).toEqual([
    `signed in to ${API}`,
    {
      limit: 5,
      operation: "listPendingBlobDeletions",
      organizationId: ORGANIZATION_ID,
    },
  ]);
});

describe("changes to the user's organization", () => {
  const MEMBER = {
    createdAt: "2026-01-01T00:00:00.000Z",
    disabledAt: null,
    disabledByUserId: null,
    encapsulationKeyFingerprint: "kem",
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-01-01T00:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: "profile-1",
    signingKeyFingerprint: "sign",
    status: "active",
    twoFactorRequired: true,
    updatedAt: "2026-01-01T00:00:00.000Z",
    userId: "user-2",
  };
  const actionsOf = (tearleads: Tearleads) =>
    createEngineOrgManagerActions({
      apiBaseUrl: API,
      client: engineAnswering().client,
      tearleads,
    });
  type Actions = ReturnType<typeof actionsOf>;
  const requireTwoFactor = (actions: Actions) =>
    actions.setRosterTwoFactorRequired("user-2", true);
  const setMemberProfile = (actions: Actions) =>
    actions.updateRosterEntry("user-2", "profile-1");
  const setProfile = (actions: Actions) => actions.updateProfile("profile-9");

  test.each([
    [
      requireTwoFactor,
      { rosterUser: MEMBER },
      {
        operation: "setRosterTwoFactorRequired",
        required: true,
        userId: "user-2",
      },
      MEMBER,
    ],
    [
      setMemberProfile,
      { rosterUser: MEMBER },
      {
        operation: "updateRosterEntry",
        profileDocumentId: "profile-1",
        userId: "user-2",
      },
      MEMBER,
    ],
    [
      setProfile,
      { organizationId: "org-2", profileDocumentId: "profile-9" },
      { operation: "updateOrgProfile", profileDocumentId: "profile-9" },
      { organizationId: "org-2", profileDocumentId: "profile-9" },
    ],
    [
      setProfile,
      {},
      { operation: "updateOrgProfile", profileDocumentId: "profile-9" },
      { organizationId: ORGANIZATION_ID, profileDocumentId: null },
    ],
  ])(
    "signs in, asks and gives the answer (%#)",
    async (change, answer, request, expected) => {
      const steps = recordRequests(answer);
      expect(await change(actionsOf(signedIn()))).toEqual(expected as never);
      expect(steps).toEqual([
        `signed in to ${API}`,
        { ...request, organizationId: ORGANIZATION_ID },
      ]);
    },
  );

  test("the device's own data usage needs no request", async () => {
    const steps = recordRequests({});
    const { client, methods } = engineAnswering({
      getOrgReadModel: {
        kind: "orgReadModel",
        readModel: {
          dataUsage: {
            blobByteLength: 4,
            blobCount: 1,
            categoryBreakdown: [],
            documentByteLength: 9,
            documentCount: 2,
            documentUpdateCount: 3,
            totalByteLength: 13,
          },
          organizationId: ORGANIZATION_ID,
        },
      },
    });
    const usage = await createEngineOrgManagerActions({
      apiBaseUrl: API,
      client,
      tearleads: signedIn(),
    }).loadLocalDataUsage();
    expect(usage).toMatchObject({
      blobs: { blobCount: 1, byteLength: 4 },
      organizationId: ORGANIZATION_ID,
      totalByteLength: 13,
    });
    expect(methods).toEqual(["getOrgReadModel"]);
    expect(steps).toEqual([]);
  });

  test("without an organization, nothing is asked", async () => {
    const steps = recordRequests({ rosterUser: MEMBER });
    const actions = actionsOf(signedIn(null));
    for (const change of [requireTwoFactor, setMemberProfile, setProfile]) {
      expect(await change(actions)).toBeNull();
    }
    expect(steps).toEqual([]);
  });
});
