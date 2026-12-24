import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEnrollmentTestEngine,
  createRootShell,
  ENROLLMENT_API_BASE_URL,
  ENROLLMENT_USER_ID,
} from "../../../test/helpers/client/enrollmentTestEngine";
import { loginViaEngine, registerViaEngine } from "./engineAuthActions";
import { ensureAuthenticatedEngineSyncSession } from "./engineAuthSessionHelpers";
import { startEngineDevicePairing } from "./engineDevicePairingStart";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function install() {
  const engine = createEnrollmentTestEngine([{ kind: "enrolled" }]);
  const tearleads = await createRootShell({ engine: engine.client });
  cleanups.push(() => tearleads.dispose());
  const dispatched = spyOn(engine.client, "dispatch");
  return {
    client: engine.client,
    engine,
    /** What was asked of the engine so far, without the reads of its database. */
    asked: () =>
      dispatched.mock.calls
        .map(([command]) => command.method)
        .filter((method) => !method.startsWith("get")),
    dispatched,
    tearleads,
  };
}

test("no sign-in begins while the user keeps the app offline", async () => {
  const { asked, client, engine, tearleads } = await install();
  const signIn = () =>
    loginViaEngine(client, tearleads, ENROLLMENT_API_BASE_URL, {
      addDevice: true,
    });
  tearleads.network.setMode("offline");
  expect(await signIn()).toBe(false);
  expect(asked()).toEqual([]);
  expect(engine.signInKeys).toEqual([]);
  // Nothing was refused, so the page has only the missing network to name.
  expect(tearleads.session.snapshot.signInRefusal).toBeNull();

  tearleads.network.setMode("automatic");
  expect(await signIn()).toBe(true);
  expect(engine.signInKeys[0]).toBe("root");
});

test("no account and no pairing begins while the user keeps the app offline", async () => {
  const { asked, client, tearleads } = await install();
  tearleads.network.setMode("offline");
  const registered = await registerViaEngine(
    client,
    tearleads,
    ENROLLMENT_API_BASE_URL,
    { acceptedLegalTermsVersion: "1" },
  );
  expect(registered).toBeNull();
  const account = {
    any: true,
    apiBaseUrl: ENROLLMENT_API_BASE_URL,
    tearleads,
  };
  expect(await startEngineDevicePairing(client, undefined, account)).toEqual({
    reason: "network request failed: the app is set to stay offline",
    status: "unavailable",
  });
  expect(asked()).toEqual([]);
});

for (const online of [true, false]) {
  test(`a read that starts sync ${online ? "with" : "without"} a network says so`, async () => {
    const { client, dispatched, tearleads } = await install();
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: ENROLLMENT_USER_ID,
    });
    // An engine that has just opened has no session yet.
    dispatched.mockImplementation(async ({ method }) => {
      if (method === "syncStatus") {
        throw new Error("sync runtime is not initialized");
      }
      return { enrollment: null, kind: "deviceEnrollment" };
    });
    tearleads.network.setMode(online ? "automatic" : "offline");
    await ensureAuthenticatedEngineSyncSession(
      client,
      ENROLLMENT_API_BASE_URL,
      tearleads,
    );
    const starts = dispatched.mock.calls
      .map(([command]) => command)
      .filter((command) => command.method === "syncStart");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.online).toBe(online ? undefined : false);
  });
}
