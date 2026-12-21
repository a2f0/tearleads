import { describe, expect, spyOn, test } from "bun:test";
import type { EngineClient } from "../../engine";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { Tearleads } from "../../Tearleads";
import { fileDocumentWhenFolderIsKnown } from "../documents/engineUnfiledDocuments";
import { applyAuthenticatedEngineSession } from "./engineAuthSessionHelpers";
import { buildRenewedSessionContext } from "./engineSessionRenewal";
import {
  API_BASE_URL,
  type Command,
  createRootEngine,
  createTab,
  follow,
  OWN_ROOT,
  SHARED_FOLDER,
  SIGNED_IN,
  settle,
  signedInTab,
  signInAnswer,
} from "./engineSessionRoot.testUtils";

describe("bindEngineSessionRoot", () => {
  test("a served folder is never where new documents go", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);

    applyAuthenticatedEngineSession(tab, signInAnswer(SHARED_FOLDER));
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(tab.session.containerId).toBe(OWN_ROOT);

    const renewed = buildRenewedSessionContext(
      tab.session.snapshot,
      signInAnswer(SHARED_FOLDER),
    );
    if (!renewed) throw new Error("expected a renewed session");
    tab.session.setContext(renewed);
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(tab.runtime.input().state.documentContainerId).toBe(OWN_ROOT);
    expect(tab.runtime.input().auth.rootContainerId).toBe(OWN_ROOT);
  });

  test("before a root is verified only the local root takes documents", async () => {
    const engine = createRootEngine();
    const tab = signedInTab();
    follow(engine, tab);
    expect(tab.session.needsLocalRoot).toBe(false);
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    expect(tab.session.needsLocalRoot).toBe(true);

    engine.setLocalRoot("local-root");
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBe("local-root");
    expect(tab.session.needsLocalRoot).toBe(false);

    engine.verified.set("org-1", OWN_ROOT);
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(tab.session.containerId).toBe(OWN_ROOT);
  });

  test("an answer from before the sign-in does not count after it", async () => {
    for (const before of [null, "root-on-record"]) {
      const engine = createRootEngine();
      engine.setLocalRoot(before);
      const tab = createTab();
      follow(engine, tab);
      await settle();
      expect(tab.session.needsLocalRoot).toBe(before === null);
      expect(tab.session.documentContainerId).toBe(before);

      engine.setLocalRoot(null);
      engine.verified.set("org-1", OWN_ROOT);
      const needed: boolean[] = [];
      tab.session.subscribe(() => needed.push(tab.session.needsLocalRoot));
      tab.session.setContext(SIGNED_IN);
      expect(tab.session.documentContainerId).toBeNull();
      await settle();
      expect(tab.session.documentContainerId).toBe(OWN_ROOT);
      expect(needed).toEqual([false, false]);
    }
  });

  test("an answer for another organization does not count after a switch", async () => {
    const engine = createRootEngine();
    const tab = signedInTab();
    tab.session.setOrganizationId("org-bob");
    follow(engine, tab);
    await settle();
    expect(tab.session.snapshot.localRoot?.containerId).toBeNull();
    engine.verified.set("org-1", OWN_ROOT);
    tab.session.setOrganizationId("org-1");
    expect(tab.session.needsLocalRoot).toBe(false);
    await settle();
    expect(tab.session.needsLocalRoot).toBe(false);
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
  });

  test("an answer that fails is reported, unless the engine is gone", async () => {
    const errors: unknown[] = [];
    for (const error of [new Error("busy"), new EngineLostError("gone")]) {
      const engine = createRootEngine();
      engine.whileAnswering(() => {
        throw error;
      });
      const tab = signedInTab();
      const log = spyOn(tab, "logError").mockImplementation(
        (_message, reason) => void errors.push(reason),
      );
      follow(engine, tab);
      await settle();
      log.mockRestore();
    }
    expect(errors.map(String)).toEqual(["Error: busy"]);
  });

  test("the selected folder alone does not become the root", async () => {
    const engine = createRootEngine();
    const tab = signedInTab();
    tab.session.setContext({ containerId: SHARED_FOLDER });
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
  });

  test("only the user's own organization must be signed by the user", async () => {
    const engine = createRootEngine();
    engine.setLocalRoot("local-root");
    const tab = signedInTab();
    follow(engine, tab);
    await settle();
    expect(engine.asked.at(-1)).toEqual({
      identityTrustDomain: API_BASE_URL,
      organizationId: "org-1",
      ownerUserId: "alice",
    });
    tab.session.setContext({ organizationId: "org-bob" });
    expect(tab.session.documentContainerId).toBeNull();
    await settle();
    expect(engine.asked.at(-1)?.ownerUserId).toBeNull();
    // What belongs to the account is not put under another organization.
    expect(tab.session.documentContainerId).toBeNull();
    expect(tab.session.needsLocalRoot).toBe(false);

    engine.verified.set("org-bob", "bob-root");
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBe("bob-root");
  });

  test("a switch between known organizations needs no new answer", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT).set("org-2", "root-2");
    const tab = signedInTab();
    follow(engine, tab);
    await settle();
    tab.session.setContext({ containerId: "root-2", organizationId: "org-2" });
    await settle();
    tab.session.setContext({ containerId: OWN_ROOT, organizationId: "org-1" });
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
  });

  test("an answer about the organization left meanwhile is dropped", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT).set("org-2", "root-2");
    const tab = signedInTab();
    engine.whileAnswering(() =>
      tab.session.setContext({ containerId: null, organizationId: "org-2" }),
    );
    follow(engine, tab);
    await settle();
    expect(engine.asked.map((input) => input.organizationId)).toEqual([
      "org-1",
      "org-2",
    ]);
    expect(tab.session.documentContainerId).toBe("root-2");
    expect(tab.session.containerId).toBe("root-2");
  });

  test("an answer that arrives after a sign-out is dropped", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    engine.whileAnswering(() =>
      tab.session.setContext({
        authToken: null,
        containerId: null,
        defaultOrganizationId: null,
        isAuthenticated: false,
        organizationId: null,
        userId: null,
      }),
    );
    const afterSignOut: string[] = [];
    tab.session.subscribe(() => {
      const { rootAcknowledgments, userId } = tab.session.snapshot;
      if (userId === null)
        afterSignOut.push(...rootAcknowledgments.map((entry) => entry.userId));
    });
    follow(engine, tab);
    await settle();
    expect(engine.asked.map((input) => input.organizationId)).toEqual([
      "org-1",
      null,
    ]);
    expect(afterSignOut).toEqual([]);
    expect(tab.session.documentContainerId).toBeNull();
  });

  test("a root found during the read is not answered with none", async () => {
    const engine = createRootEngine();
    const tab = signedInTab();
    const needed: boolean[] = [];
    tab.session.subscribe(() => needed.push(tab.session.needsLocalRoot));
    engine.whileAnswering(() => {
      engine.verified.set("org-1", OWN_ROOT);
      engine.foldersChanged();
    });
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(needed).toEqual([false]);
  });

  test("a root found during a long sync does not wait for its end", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    const roots: Array<string | null> = [];
    tab.session.subscribe(() => roots.push(tab.session.documentContainerId));
    engine.whileAnswering(() => {
      engine.verified.clear();
      engine.foldersChanged();
    });
    follow(engine, tab);
    await settle();
    expect(roots[0]).toBe(OWN_ROOT);
  });

  test("a reset of the session is answered again", async () => {
    const engine = createRootEngine();
    engine.setLocalRoot("local-root");
    const tab = createTab();
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBe("local-root");
    engine.setLocalRoot(null);
    tab.session.setContext({ containerId: null, localRoot: null });
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    expect(tab.session.needsLocalRoot).toBe(true);
  });

  test("a stored root counts only once the engine confirms it", async () => {
    const stored = (tab: Tearleads, rootContainerId: string) => {
      const { signingFingerprint } = tab.identity;
      if (!signingFingerprint) throw new Error("expected an identity");
      tab.session.setContext({
        containerId: rootContainerId,
        rootAcknowledgments: [
          {
            organizationId: "org-1",
            rootContainerId,
            signingFingerprint,
            userId: "alice",
          },
        ],
      });
    };
    const engine = createRootEngine();
    const tab = signedInTab();
    stored(tab, SHARED_FOLDER);
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    expect(tab.session.needsLocalRoot).toBe(true);
    expect(engine.incidents).toEqual([]);

    engine.verified.set("org-1", OWN_ROOT);
    engine.foldersChanged();
    await settle();
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(engine.incidents).toHaveLength(1);
    expect(engine.incidents[0]).toMatchObject({
      code: "object_mismatch",
      objectId: SHARED_FOLDER,
      operation: "session.root.acknowledge",
      organizationId: "org-1",
    });

    const honest = signedInTab();
    stored(honest, OWN_ROOT);
    follow(engine, honest);
    await settle();
    expect(honest.session.documentContainerId).toBe(OWN_ROOT);
    expect(engine.incidents).toHaveLength(1);
  });

  test("a root restored after the first answer is confirmed too", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    const { signingFingerprint } = tab.identity;
    if (!signingFingerprint) throw new Error("expected an identity");
    follow(engine, tab);
    await settle();
    const stored = {
      organizationId: "org-1",
      rootContainerId: OWN_ROOT,
      signingFingerprint,
      userId: "alice",
    };
    tab.session.setContext({ rootAcknowledgments: [stored] });
    expect(tab.session.documentContainerId).toBeNull();
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);

    // An engine without that root is asked once more, not for ever.
    engine.verified.clear();
    const asked = engine.asked.length;
    tab.session.setContext({ rootAcknowledgments: [stored] });
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    tab.session.setSyncEnabled(false);
    tab.session.setContext({ authToken: "token-2" });
    await settle();
    expect(engine.asked.length - asked).toBe(1);
  });

  test("a reset during a read is answered again", async () => {
    const engine = createRootEngine();
    engine.setLocalRoot("before-the-reset");
    const tab = createTab();
    follow(engine, tab);
    await settle();
    engine.whileAnswering(() => {
      engine.setLocalRoot("after-the-reset");
      tab.session.setContext({ localRoot: null });
    });
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBe("after-the-reset");
  });

  test("a session without stored roots raises no alarm", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    tab.session.setContext({ containerId: SHARED_FOLDER });
    follow(engine, tab);
    await settle();
    expect(tab.session.containerId).toBe(OWN_ROOT);
    expect(engine.incidents).toEqual([]);
  });

  test("a root the engine no longer holds stops taking documents", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    follow(engine, tab);
    await settle();
    engine.verified.clear();
    const asked = engine.asked.length;
    engine.foldersChanged();
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    expect(engine.asked.length - asked).toBe(1);
  });

  test("a document that could not be filed is tried again when the folders change", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const tries: string[] = [];
    const client = {
      ...engine.client,
      async dispatch(command: Command) {
        if (command.method !== "loadDocumentSummary")
          return engine.client.dispatch(command);
        tries.push(command.localId);
        throw new Error("busy");
      },
    } as EngineClient;
    follow({ ...engine, client }, signedInTab());
    await settle();
    const note = { localId: "note", organizationId: "org-1" };
    fileDocumentWhenFolderIsKnown(client, note, () => undefined);
    await settle();
    expect(tries).toEqual(["note"]);

    engine.foldersChanged();
    await settle();
    expect(tries).toEqual(["note", "note"]);
  });

  test("a question that an engine left unanswered goes to the next one", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    const loseEngine = () => {
      throw new EngineLostError("The engine stopped.");
    };
    engine.whileAnswering(loseEngine);
    const tab = signedInTab();
    follow(engine, tab);
    await settle();
    expect(tab.session.documentContainerId).toBeNull();
    expect(tab.session.needsLocalRoot).toBe(false);
    engine.replaced();
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);

    // Nor does the page forget a root, or take another, over a restart.
    engine.whileAnswering(loseEngine);
    engine.replaced();
    await settle();
    applyAuthenticatedEngineSession(tab, signInAnswer(SHARED_FOLDER));
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
  });

  test("a new engine answers for the same session", async () => {
    const first = createRootEngine();
    first.verified.set("org-1", OWN_ROOT);
    const tab = signedInTab();
    const stop = follow(first, tab);
    await settle();
    stop();
    expect(first.listeners.size).toBe(0);
    expect(first.restartListeners.size).toBe(0);
    first.foldersChanged();

    const second = createRootEngine();
    second.verified.set("org-1", OWN_ROOT);
    follow(second, tab);
    applyAuthenticatedEngineSession(tab, signInAnswer(SHARED_FOLDER));
    await settle();
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
  });
});

describe("a session renewal", () => {
  test("leaves the user in the organization they work in", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT).set("org-2", "root-2");
    const tab = signedInTab();
    follow(engine, tab);
    tab.session.setContext({ containerId: "root-2", organizationId: "org-2" });
    await settle();
    const renewed = buildRenewedSessionContext(
      tab.session.snapshot,
      signInAnswer(OWN_ROOT),
    );
    if (!renewed) throw new Error("expected a renewed session");
    expect("containerId" in renewed).toBe(false);
    tab.session.setContext(renewed);
    expect(tab.session.organizationId).toBe("org-2");
    expect(tab.session.containerId).toBe("root-2");
    expect(tab.session.documentContainerId).toBe("root-2");
  });

  test("cannot move the user to an organization the answer names", () => {
    const tab = signedInTab();
    const renewed = buildRenewedSessionContext(
      tab.session.snapshot,
      signInAnswer(SHARED_FOLDER, "org-bob"),
    );
    expect(renewed?.organizationId).toBe("org-1");
    expect(renewed?.defaultOrganizationId).toBe("org-1");
  });
});
