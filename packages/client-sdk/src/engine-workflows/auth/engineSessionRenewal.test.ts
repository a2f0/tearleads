import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { renewSessionViaEngine } from "./engineAuthLoginHelpers";
import { bindEngineSessionRenewal } from "./engineSessionRenewal";

const API_BASE_URL = "https://api.example.test";
const WORKFLOW_ID = 41;

/** An engine that replaced `stale-token` on its own, holding the result. */
function createRenewedEngine() {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const methods: string[] = [];
  const claimTokens: string[] = [];
  let status = {} as EngineWasmSyncStatus;
  const client = {
    async dispatch(command: Parameters<EngineClient["dispatch"]>[0]) {
      methods.push(command.method);
      if (command.method === "syncStatus") {
        return { kind: "syncStatus", status };
      }
      if (command.method !== "takeRemoteWorkflowResult") {
        throw new Error(`unexpected command: ${command.method}`);
      }
      claimTokens.push(command.claimToken);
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
    emit(next: Partial<EngineWasmSyncStatus>) {
      status = next as EngineWasmSyncStatus;
      for (const listener of listeners) listener(status);
    },
    methods,
  };
}

function signIn(authToken: string, engine: EngineClient): Tearleads {
  const shell: Tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
    onSessionExpired: () => renewSessionViaEngine(engine, shell, API_BASE_URL),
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

    const claims = engine.claimTokens.length;
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(engine.claimTokens.slice(claims)).toEqual([
      "renewed-token",
      "renewed-token",
    ]);
    for (const tab of tabs) {
      expect(tab.session.authToken).toBe("renewed-token");
      tab.dispose();
    }
  });

  test("leaves a session the engine did not replace alone", async () => {
    const engine = createRenewedEngine();
    const tab = signIn("other-token", engine.client);
    const unsubscribe = bindEngineSessionRenewal(engine.client, tab);
    engine.emit({});
    await Bun.sleep(5);
    expect(engine.claimTokens).toEqual([]);

    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("other-token");
    expect(engine.claimTokens).toEqual(["other-token"]);

    unsubscribe();
    engine.emit({ sessionSignInRequired: true });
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
    const engine = createRenewedEngine();
    const tab = signIn("stale-token", engine.client);
    const unsubscribe = bindEngineSessionRenewal(engine.client, tab);
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    unsubscribe();
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("stale-token");
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("keeps a sign-in that finished while the result was collected", async () => {
    const engine = createRenewedEngine();
    const tab = signIn("stale-token", engine.client);
    bindEngineSessionRenewal(engine.client, tab);
    engine.emit({ renewedSessionWorkflowId: WORKFLOW_ID });
    tab.session.setAuthToken("signed-in-token");
    await Bun.sleep(5);
    expect(tab.session.authToken).toBe("signed-in-token");
    expect(tab.session.isAuthenticated).toBe(true);
    tab.dispose();
  });

  test("runs the host sign-in once when the engine asks for it", async () => {
    const engine = createRenewedEngine();
    let renewals = 0;
    const shell = createEngineRuntimeShell({
      apiBaseUrl: API_BASE_URL,
      identity: {
        signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
      },
      logger: quietLogger,
      onSessionExpired: async () => {
        renewals += 1;
        return { status: "refused" };
      },
    });
    shell.session.setContext({
      authToken: "stale-token",
      isAuthenticated: true,
      userId: "user-1",
    });
    bindEngineSessionRenewal(engine.client, shell);
    engine.emit({ sessionSignInRequired: true });
    engine.emit({ sessionSignInRequired: true });
    await Bun.sleep(5);
    expect(renewals).toBe(1);
    expect(shell.session.isAuthenticated).toBe(false);
    shell.dispose();
  });
});
