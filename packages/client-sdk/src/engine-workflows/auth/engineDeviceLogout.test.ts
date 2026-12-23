import { afterEach, expect, test } from "bun:test";
import {
  createEnrollmentTestEngine,
  createRootShell,
  ENROLLMENT_API_BASE_URL,
} from "../../../test/helpers/client/enrollmentTestEngine";
import { loginViaEngine, logoutRemoteViaEngine } from "./engineAuthActions";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type LogOut = (
  cleanup: (current: () => boolean) => Promise<void>,
) => Promise<boolean>;

for (const path of ["through the engine", "without an engine"] as const) {
  test(`a log out ${path} that deletes the device keys leaves an install that says so until it signs in`, async () => {
    const engine = createEnrollmentTestEngine([{ kind: "enrolled" }]);
    const tearleads = await createRootShell({ engine: engine.client });
    cleanups.push(() => tearleads.dispose());
    const { session } = tearleads;
    const signIn = () =>
      loginViaEngine(engine.client, tearleads, ENROLLMENT_API_BASE_URL, {
        addDevice: true,
      });
    expect(await signIn()).toBe(true);

    const logOut: LogOut =
      path === "through the engine"
        ? (cleanup) => logoutRemoteViaEngine(engine.client, tearleads, cleanup)
        : (cleanup) => session.logoutRemote(cleanup);
    const said: unknown[] = [];
    const stop = session.subscribe(() =>
      said.push(session.snapshot.signInRefusal),
    );
    await logOut(async (current) => {
      session.setContext({ signInRefusal: "device_unknown" });
      await Promise.resolve();
      // It is no sign-in, so the deletion goes on.
      expect(current()).toBe(true);
    });
    stop();
    expect(said.at(-1)).toBe("device_unknown");
    expect(session.isAuthenticated).toBe(false);

    expect(await signIn()).toBe(true);
    expect(session.snapshot.signInRefusal).toBeNull();
    // An ordinary log out has nothing to say.
    session.logout();
    expect(session.snapshot.signInRefusal).toBeNull();
  });
}
