import { afterEach, expect, test } from "bun:test";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import {
  createRootShell,
  createSignInTestEngine,
  SIGN_IN_API_BASE_URL,
} from "../../../test/helpers/client/signInTestEngine";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { loginViaEngine, registerViaEngine } from "./engineAuthActions";
import { endEngineSignIn } from "./engineAuthSessionHelpers";
import { closeEngineRootIdentity } from "./engineOpenIdentity";
import {
  finishEngineDevicePairing,
  recoverEngineWithSeedPhrase,
} from "./enginePairingAndDevices";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An install with an imported identity that nobody has signed in with. */
async function install(options?: Parameters<typeof createSignInTestEngine>[0]) {
  const engine = createSignInTestEngine(options);
  const { client } = engine;
  const tearleads = await createRootShell({ engine: client });
  cleanups.push(() => tearleads.dispose());
  const seedPhrase = createIdentitySeedPhrase();
  await tearleads.identity.importSeedPhrase(seedPhrase);
  const { rootIdentity } = tearleads.identity;
  if (!rootIdentity) throw new Error("expected imported rootIdentity");
  return {
    engine,
    methods: () => engine.commands.map((command) => command.method),
    rootIdentity,
    start: {
      pairing: () =>
        finishEngineDevicePairing(
          client,
          tearleads,
          "pair-1",
          rootIdentity.signingFingerprint,
          undefined,
          null,
          SIGN_IN_API_BASE_URL,
        ),
      recovery: () =>
        recoverEngineWithSeedPhrase(client, tearleads, SIGN_IN_API_BASE_URL, {
          rootIdentity,
          seedPhrase,
        }),
      // This engine knows no registration, so it gets no further than asking.
      registration: () =>
        registerViaEngine(client, tearleads, SIGN_IN_API_BASE_URL, {
          acceptedLegalTermsVersion: "1",
        }),
      "sign-in": () => loginViaEngine(client, tearleads, SIGN_IN_API_BASE_URL),
    },
    tearleads,
  };
}

const WITH_ROOT_KEYS = ["registration", "sign-in"] as const;

test.each(["pairing", "recovery", ...WITH_ROOT_KEYS] as const)(
  "a %s starts the engine for its identity, signed out",
  async (kind) => {
    const { engine, rootIdentity, start } = await install();
    await start[kind]();
    const { signingFingerprint } = rootIdentity;
    expect(engine.commands.filter((it) => it.method === "syncStart")).toEqual([
      {
        config: {
          apiOrigin: SIGN_IN_API_BASE_URL,
          appKind: "documents",
          deviceId: `signing-key:${signingFingerprint}`,
          userId: `pre-auth-${signingFingerprint.slice(0, 12)}`,
        },
        initialCrawl: false,
        method: "syncStart",
      },
    ]);
  },
);

test("a sign-in that is left while it waits for its turn touches nothing", async () => {
  const signingIn = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<null>();
  const { engine, methods, start, tearleads } = await install({
    onSignIn: () => {
      signingIn.resolve();
      return answer.promise;
    },
  });
  const first = start["sign-in"]();
  await signingIn.promise;
  const second = start["sign-in"]();
  tearleads.session.logout();
  answer.resolve(null);
  expect(await Promise.all([first, second])).toEqual([false, false]);
  expect(engine.signIns).toHaveLength(1);
  // The one that was left is ended, and nothing starts the engine again.
  expect(methods().filter((method) => method === "syncStart")).toHaveLength(1);
});

test.each(WITH_ROOT_KEYS)(
  "a %s opens the root identity before it asks the server",
  async (kind) => {
    const { methods, start } = await install();
    await start[kind]();
    const steps: EngineClientCommand["method"][] = [
      "syncStart",
      "openIdentity",
      "remoteAuthWorkflow",
    ];
    expect(methods().filter((method) => steps.includes(method))).toEqual(steps);
  },
);

test.each(WITH_ROOT_KEYS)(
  "a %s that is left while the engine starts opens no root identity",
  async (kind) => {
    let leave = () => {};
    const { methods, start, tearleads } = await install({
      onCommand: (method) => {
        if (method === "syncStart") leave();
      },
    });
    leave = () => tearleads.session.logout();
    expect(await start[kind]()).toBeFalsy();
    expect(methods().at(-1)).toBe("syncStart");
  },
);

test.each(WITH_ROOT_KEYS)(
  "a %s that is left while its root identity waits to be opened opens none",
  async (kind) => {
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const { engine, methods, start, tearleads } = await install({
      onCommand: (method) => {
        if (method === "syncStart") started.resolve();
        return method === "closeIdentity" ? closed.promise : undefined;
      },
    });
    const closing = closeEngineRootIdentity(engine.client);
    const outcome = start[kind]();
    await started.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    tearleads.session.logout();
    closed.resolve();
    await closing;
    expect(await outcome).toBeFalsy();
    expect(methods()).not.toContain("openIdentity");
    expect(methods()).not.toContain("remoteAuthWorkflow");
  },
);

test("the next sign-in goes ahead though the engine failed to end the last", async () => {
  let leave = () => {};
  const { start, tearleads } = await install({
    onCommand: (method) => {
      if (method === "syncLogout") throw new Error("worker lost");
    },
    onSignIn: (count) => {
      if (count === 1) leave();
      return null;
    },
  });
  leave = () => tearleads.session.logout();
  expect(await start["sign-in"]()).toBe(false);
  expect(await start["sign-in"]()).toBe(true);
  expect(tearleads.session.authToken).toBe("tok-2");
});

test("the engine ends one sign-in after the other", async () => {
  const ended = Promise.withResolvers<void>();
  const asked: string[] = [];
  const client = {
    dispatch: async ({ method }: { readonly method: string }) => {
      asked.push(method);
      await ended.promise;
    },
  } as unknown as EngineClient;
  endEngineSignIn(client);
  endEngineSignIn(client);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(asked).toEqual(["syncLogout"]);
  ended.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(asked).toEqual(["syncLogout", "syncLogout"]);
});

test("an empty organization in the answer leaves the former one", async () => {
  const { start, tearleads } = await install({
    onSignIn: () => ({ organizationId: "" }),
  });
  tearleads.session.setContext({ defaultOrganizationId: "org-own" });
  expect(await start["sign-in"]()).toBe(true);
  expect(tearleads.session.snapshot).toMatchObject({
    defaultOrganizationId: "org-own",
    organizationId: "org-own",
  });
});
