import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type {
  EngineShellSessionRenewalResult,
  EngineShellSessionRenewer,
} from "../../client/session/engineShellSession";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { renewSessionViaEngine } from "./engineAuthLoginHelpers";
import {
  bindEngineSessionRenewal,
  buildRenewedSessionContext,
  settleEngineRenewal,
} from "./engineSessionRenewal";

const API_BASE_URL = "https://api.example.test";
const WORKFLOW_ID = 41;

/** An engine that replaced `stale-token` on its own, holding the result. */
function createRenewedEngine() {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const methods: string[] = [];
  const claimTokens: string[] = [];
  let status = {} as EngineWasmSyncStatus;
  let lostClaims = 0;
  const whileAnswering = new Map<string, () => void>();
  const interrupt = (method: string) => {
    const listener = whileAnswering.get(method);
    whileAnswering.delete(method);
    listener?.();
  };
  const client = {
    async dispatch(command: Parameters<EngineClient["dispatch"]>[0]) {
      methods.push(command.method);
      if (command.method === "syncStatus") {
        const read = { kind: "syncStatus", status };
        interrupt(command.method);
        return read;
      }
      if (command.method !== "takeRemoteWorkflowResult") {
        throw new Error(`unexpected command: ${command.method}`);
      }
      claimTokens.push(command.claimToken);
      if (lostClaims > 0) {
        lostClaims -= 1;
        throw new Error("worker unavailable");
      }
      interrupt(command.method);
      const found = command.claimToken === "stale-token";
      return {
        kind: "remoteWorkflowResult",
        result: found
          ? {
              data: {
                organizationId: "org-1",
                token: "renewed-token",
                userId: "user-1",
              },
              found,
              kind: "remoteAuthWorkflow",
              operation: "login",
              workflowId: command.workflowId,
            }
          : { found, workflowId: command.workflowId },
      };
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    claimTokens,
    client,
    listeners,
    /** Runs `listener` while the next answer to `method` is on its way. */
    whileAnswering(method: string, listener: () => void) {
      whileAnswering.set(method, listener);
    },
    loseNextClaim() {
      lostClaims += 1;
    },
    setStatus(next: Partial<EngineWasmSyncStatus>) {
      status = next as EngineWasmSyncStatus;
    },
    emit(next: Partial<EngineWasmSyncStatus>) {
      status = next as EngineWasmSyncStatus;
      for (const listener of listeners) listener(status);
    },
    methods,
  };
}

type RenewedEngine = ReturnType<typeof createRenewedEngine>;

function signIn(
  authToken: string,
  engine: EngineClient,
  onSessionExpired: (
    shell: Tearleads,
  ) => ReturnType<EngineShellSessionRenewer> = (tab) =>
    renewSessionViaEngine(engine, tab, API_BASE_URL),
): Tearleads {
  const shell: Tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
    onSessionExpired: () => onSessionExpired(shell),
  });
  shell.session.setContext({
    authToken,
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  return shell;
}

/** A signed-in host that follows a fresh engine. */
function followEngine(authToken: string) {
  const engine = createRenewedEngine();
  const tab = signIn(authToken, engine.client);
  const unsubscribe = bindEngineSessionRenewal(engine.client, tab);
  return { engine, tab, unsubscribe };
}

describe("bindEngineSessionRenewal", () => {
  test("every host that held the refused token takes the renewed session", async () => {
    const engine = createRenewedEngine();
    const tabs = [
      signIn("stale-token", engine.client),
      signIn("stale-token", engine.client),
    ];
    const signIns = tabs.map((tab) => tab.session.captureSignIn());
    for (const tab of tabs) bindEngineSessionRenewal(engine.client, tab);

    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);

    for (const tab of tabs) {
      expect(tab.session.authToken).toBe("renewed-token");
      expect(tab.session.organizationId).toBe("org-1");
    }
    // The same sign-in continues, and no host signed in again by itself.
    expect(signIns.map((current) => current())).toEqual([true, true]);
    expect(new Set(engine.methods)).toEqual(
      new Set(["syncStatus", "takeRemoteWorkflowResult"]),
    );
    // Status keeps repeating the result, which each host collects only once.
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(engine.claimTokens).toEqual(["stale-token", "stale-token"]);
    for (const tab of tabs) {
      expect(tab.session.authToken).toBe("renewed-token");
      tab.dispose();
    }
  });

  test("leaves a session the engine did not replace alone", async () => {
    const { engine, tab, unsubscribe } = followEngine("other-token");
    engine.emit({});
    await Bun.sleep(5);
    expect(engine.claimTokens).toEqual([]);

    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("other-token");
    expect(engine.claimTokens).toEqual(["other-token"]);

    unsubscribe();
    engine.emit({ sessionStanding: "sign_in_required" });
    await Bun.sleep(5);
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("a host that binds after the renewal still takes it", async () => {
    const engine = createRenewedEngine();
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    const tab = signIn("stale-token", engine.client);
    bindEngineSessionRenewal(engine.client, tab);
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("renewed-token");
    tab.dispose();
  });

  test("a host that stopped following mid-claim is left signed in", async () => {
    const { engine, tab, unsubscribe } = followEngine("stale-token");
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    unsubscribe();
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("stale-token");
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("keeps a sign-in that finished while the result was collected", async () => {
    const { engine, tab } = followEngine("stale-token");
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    tab.session.setAuthToken("signed-in-token");
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("signed-in-token");
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("keeps the organization chosen while the result was collected", async () => {
    const { engine, tab } = followEngine("stale-token");
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    tab.session.setContext({ organizationId: "org-2" });
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("renewed-token");
    expect(tab.session.organizationId).toBe("org-2");
    tab.dispose();
  });

  test.each<[string, (engine: RenewedEngine, tab: Tearleads) => void]>([
    ["a newer status", (engine) => engine.emit({ sessionStanding: "usable" })],
    ["a new sign-in", (_, tab) => tab.session.setAuthToken("signed-in-token")],
  ])("ignores a first status overtaken by %s", async (_name, overtake) => {
    const engine = createRenewedEngine();
    let renewals = 0;
    const tab = signIn("stale-token", engine.client, async () => {
      renewals += 1;
      return { status: "refused" };
    });
    engine.setStatus({ sessionStanding: "sign_in_required" });
    engine.whileAnswering("syncStatus", () => overtake(engine, tab));
    bindEngineSessionRenewal(engine.client, tab);
    await Bun.sleep(5);
    expect(renewals).toBe(0);
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("finishes a claim while the engine renews yet again", async () => {
    const { engine, tab } = followEngine("stale-token");
    engine.whileAnswering("takeRemoteWorkflowResult", () =>
      engine.emit({ sessionStanding: "renewing" }),
    );
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    // The next result is only handed to a holder of this token.
    expect(tab.session.authToken).toBe("renewed-token");
    tab.dispose();
  });

  test("drops a claim once the engine asks for a sign-in instead", async () => {
    const engine = createRenewedEngine();
    const tab = signIn("stale-token", engine.client, async () => {
      await Bun.sleep(1);
      return { status: "refused" };
    });
    bindEngineSessionRenewal(engine.client, tab);
    engine.whileAnswering("takeRemoteWorkflowResult", () =>
      engine.emit({ sessionStanding: "sign_in_required" }),
    );
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(10);
    expect(tab.session.authToken).toBeNull();
    expect(tab.session.isAuthenticated).toBe(false);
    tab.dispose();
  });

  test("tries again when a claim does not get through", async () => {
    const { engine, tab } = followEngine("stale-token");
    engine.loseNextClaim();
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("stale-token");
    expect(tab.session.isAuthenticated).toBe(true);
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("renewed-token");
    tab.dispose();
  });

  test("signs in again after an unsettled attempt and for a later session", async () => {
    const engine = createRenewedEngine();
    const renewedAs = (authToken: string) => ({
      context: { authToken, userId: "user-1" },
      status: "renewed" as const,
    });
    const outcomes: EngineShellSessionRenewalResult[] = [
      { status: "pending" },
      renewedAs("second-token"),
      renewedAs("third-token"),
    ];
    const tab = signIn(
      "stale-token",
      engine.client,
      async () => outcomes.shift() ?? null,
    );
    bindEngineSessionRenewal(engine.client, tab);
    for (const token of ["stale-token", "second-token", "third-token"]) {
      engine.emit({ sessionStanding: "sign_in_required" });
      await Bun.sleep(5);
      expect(tab.session.authToken).toBe(token);
    }
    tab.dispose();
  });

  test("runs the host sign-in once when the engine asks for it", async () => {
    const engine = createRenewedEngine();
    let renewals = 0;
    const shell = signIn("stale-token", engine.client, async () => {
      renewals += 1;
      return { status: "refused" };
    });
    bindEngineSessionRenewal(engine.client, shell);
    engine.emit({ sessionStanding: "sign_in_required" });
    engine.emit({ sessionStanding: "sign_in_required" });
    await Bun.sleep(5);
    expect(renewals).toBe(1);
    expect(shell.session.isAuthenticated).toBe(false);
    shell.dispose();
  });
});

test("a renewal leaves the user in the organization and folder they work in", () => {
  const { tab, unsubscribe } = followEngine("stale-token");
  tab.session.setContext({ containerId: "root-2", organizationId: "org-2" });
  const renewed = buildRenewedSessionContext(tab.session.snapshot, {
    organizationId: "org-named-by-the-answer",
    rootContainerId: "folder-named-by-the-answer",
    token: "renewed-token",
    userId: "user-1",
  });
  if (!renewed) throw new Error("expected a renewed session");
  tab.session.setContext(renewed);
  expect(tab.session.snapshot).toMatchObject({
    authToken: "renewed-token",
    containerId: "root-2",
    defaultOrganizationId: "org-1",
    organizationId: "org-2",
  });
  unsubscribe();
});

describe("a request refused while the engine is renewing", () => {
  test.each([
    ["waits for the engine instead of signing in again", false],
    ["is not misled by a status from before the renewal", true],
  ])("%s", async (_name, olderStatusArrives) => {
    const engine = createRenewedEngine();
    const tab = signIn("stale-token", engine.client);
    engine.emit({ sessionStanding: "renewing" });
    if (olderStatusArrives) {
      engine.whileAnswering("syncStatus", () => {
        engine.emit({ sessionStanding: "usable" });
        engine.setStatus({ sessionStanding: "renewing" });
      });
    }
    const renewed = tab.session.renewExpired();
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("stale-token");

    engine.emit({
      renewedSessionWorkflowId: WORKFLOW_ID,
      sessionStanding: "usable",
    });
    expect(await renewed).toBe(true);
    expect(tab.session.authToken).toBe("renewed-token");
    expect(new Set(engine.methods)).toEqual(
      new Set(["syncStatus", "takeRemoteWorkflowResult"]),
    );
    expect(engine.listeners.size).toBe(0);
    tab.dispose();
  });

  test.each([
    ["is refused", "renewed-token", { status: "refused" }],
    ["fails", "renewed-token", null],
    ["is still pending", "renewed-token", { status: "pending" }],
    [
      "returns another user",
      "renewed-token",
      {
        context: { authToken: "other-token", userId: "user-2" },
        status: "renewed",
      },
    ],
    // That sign-in came last, so it revoked the adopted session.
    [
      "succeeds",
      "latest-token",
      {
        context: { authToken: "latest-token", userId: "user-1" },
        status: "renewed",
      },
    ],
  ] satisfies [string, string, EngineShellSessionRenewalResult | null][])(
    "holds a live session when one is adopted and the host sign-in %s",
    async (_name, liveToken, outcome) => {
      const engine = createRenewedEngine();
      const signInEnds = Promise.withResolvers<void>();
      const tab = signIn("stale-token", engine.client, async () => {
        await signInEnds.promise;
        if (!outcome) throw new Error("offline");
        return outcome;
      });
      const renewed = tab.session.renewExpired();
      tab.session.adoptRenewal("stale-token", {
        authToken: "renewed-token",
        userId: "user-1",
      });
      // Other changes to the session do not make the token less of a renewal.
      tab.session.setOrganizationId("org-2");
      signInEnds.resolve();
      expect(await renewed).toBe(true);
      expect(tab.session.authToken).toBe(liveToken);
      expect(tab.session.isAuthenticated).toBe(true);
      tab.dispose();
    },
  );

  test("does not sign in over a session adopted meanwhile", async () => {
    const engine = createRenewedEngine();
    const tab = signIn("stale-token", engine.client);
    engine.whileAnswering("syncStatus", () => {
      tab.session.adoptRenewal("stale-token", {
        authToken: "renewed-token",
        userId: "user-1",
      });
    });
    expect(await tab.session.renewExpired()).toBe(true);
    expect(tab.session.authToken).toBe("renewed-token");
    expect(engine.methods).toEqual(["syncStatus"]);
    tab.dispose();
  });

  test("fails without signing the user out when the engine takes too long", async () => {
    const engine = createRenewedEngine();
    const shell = signIn("stale-token", engine.client, (tab) =>
      settleEngineRenewal(engine.client, tab, 5),
    );
    engine.emit({ sessionStanding: "renewing" });
    expect(await shell.session.renewExpired()).toBe(false);
    expect(shell.session.isAuthenticated).toBe(true);
    expect(shell.session.authToken).toBe("stale-token");
    expect(engine.listeners.size).toBe(0);
    shell.dispose();
  });
});
