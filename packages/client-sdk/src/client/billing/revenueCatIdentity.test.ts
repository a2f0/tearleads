import { expect, test } from "bun:test";
import {
  createCoordinator as coordinator,
  createRecordingBackend as createBackend,
  createDeferred,
  createGate,
  flushMacrotask,
  neverSettles,
  pauseLogin,
  runNoopRead,
} from "../../../test/helpers/client/revenueCatFakes";
import { revenueCatOperationTimeoutMs } from "./revenueCatErrors";

function configureAnonymously(identity: ReturnType<typeof coordinator>) {
  return runNoopRead(identity, "test setup", { requiresKnownIdentity: false });
}

test("initial configuration establishes the requested identity", async () => {
  const backend = createBackend();

  await coordinator(backend).identify("user-1");

  expect(backend.calls).toEqual(["configure:user-1"]);
});

test("identification logs in after anonymous configuration", async () => {
  const backend = createBackend();
  const identity = coordinator(backend);

  await configureAnonymously(identity);
  await identity.identify("user-1");

  expect(backend.calls).toEqual(["configure:anonymous", "login:user-1"]);
});

test("concurrent same-user identification shares one login", async () => {
  const backend = createBackend();
  const login = pauseLogin(backend);
  const identity = coordinator(backend);
  await configureAnonymously(identity);

  const first = identity.identify("user-1");
  const second = identity.identify("user-1");
  await login.started.promise;
  expect(backend.calls).toEqual(["configure:anonymous", "login:user-1"]);

  login.release.resolve();
  await Promise.all([first, second]);
  expect(backend.calls).toEqual(["configure:anonymous", "login:user-1"]);
});

test("different-user identity transitions do not overlap", async () => {
  const backend = createBackend();
  const firstLogin = createGate();
  const secondLogin = createGate();
  backend.logIn = async (input) => {
    backend.calls.push(`login:${input.appUserId}`);
    if (input.appUserId === "user-1") {
      await firstLogin.wait();
      return;
    }
    await secondLogin.wait();
  };
  const identity = coordinator(backend);
  await configureAnonymously(identity);

  const first = identity.identify("user-1");
  const second = identity.identify("user-2");
  await firstLogin.started.promise;
  expect(backend.calls).toEqual(["configure:anonymous", "login:user-1"]);

  firstLogin.release.resolve();
  await secondLogin.started.promise;
  expect(backend.calls).toEqual([
    "configure:anonymous",
    "login:user-1",
    "login:user-2",
  ]);
  secondLogin.release.resolve();
  await Promise.all([first, second]);
});

test("a delayed identity recovery clears its timeout wedge", async () => {
  const backend = createBackend();
  const recovery = createDeferred();
  const readRan = createDeferred();
  let attempts = 0;
  backend.logIn = async (input) => {
    attempts += 1;
    backend.calls.push(`login:${input.appUserId}`);
    if (attempts === 1) throw new Error("login failed");
    await recovery.promise;
  };
  const identity = coordinator(backend, 5);
  await configureAnonymously(identity);

  await expect(identity.identify("user-1")).rejects.toThrow("login failed");
  let reads = 0;
  const read = identity.runProviderOperation({
    operation: async () => {
      reads += 1;
      readRan.resolve();
    },
    operationName: "test read",
  });
  await expect(read).rejects.toThrow(
    "RevenueCat test read timed out after 5ms",
  );
  await expect(identity.identify("user-2")).rejects.toThrow(
    "RevenueCat test read timed out after 5ms",
  );
  recovery.resolve();
  await readRan.promise;
  await flushMacrotask();
  await identity.identify("user-1");

  expect(attempts).toBe(2);
  expect(reads).toBe(1);
});

test("a permanent identity failure blocks customer reads until identify", async () => {
  const backend = createBackend();
  let attempts = 0;
  let allowLogin = false;
  backend.logIn = async () => {
    attempts += 1;
    if (!allowLogin) throw new Error("login denied");
  };
  const identity = coordinator(backend);
  await configureAnonymously(identity);

  await expect(identity.identify("user-1")).rejects.toThrow("login denied");
  const customerRead = () =>
    identity.runProviderOperation({
      operation: async () => "customer read",
      operationName: "customer read",
    });
  await expect(customerRead()).rejects.toThrow("login denied");
  await expect(customerRead()).rejects.toThrow("login denied");
  expect(attempts).toBe(2);

  const offeringRead = identity.runProviderOperation({
    operation: async () => "offering",
    operationName: "offering read",
    requiresKnownIdentity: false,
  });
  expect(await offeringRead).toBe("offering");

  allowLogin = true;
  await identity.identify("user-1");
  expect(await customerRead()).toBe("customer read");
  expect(attempts).toBe(3);
});

test("reset clears the identity before the same user returns", async () => {
  const backend = createBackend();
  const identity = coordinator(backend);

  await identity.identify("user-1");
  await identity.reset();
  await identity.identify("user-1");

  expect(backend.calls).toEqual(["configure:user-1", "logout", "login:user-1"]);
});

test("reset logs out an identity restored by bare configuration", async () => {
  const backend = createBackend();
  const identity = coordinator(backend);

  await configureAnonymously(identity);
  await identity.reset();

  expect(backend.calls).toEqual(["configure:anonymous", "logout"]);
});

test("identity settlement waits for a queued login", async () => {
  const backend = createBackend();
  const login = pauseLogin(backend);
  const identity = coordinator(backend);
  await configureAnonymously(identity);
  const identifying = identity.identify("user-1");
  await login.started.promise;

  let settled = false;
  const settling = runNoopRead(identity, "test read").then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);

  login.release.resolve();
  await Promise.all([identifying, settling]);
  expect(settled).toBe(true);
});

test("an identity change cannot overtake a provider operation", async () => {
  const backend = createBackend();
  const operation = createGate();
  const identity = coordinator(backend);
  await identity.identify("user-1");
  const reading = identity.runProviderOperation({
    operation: () => operation.wait(),
    operationName: "test read",
  });
  await operation.started.promise;

  const identifying = identity.identify("user-2");
  await Promise.resolve();
  expect(backend.calls).toEqual(["configure:user-1"]);

  operation.release.resolve();
  await Promise.all([reading, identifying]);
  expect(backend.calls).toEqual(["configure:user-1", "login:user-2"]);
});

test("a configuration timeout never starts a second configure", async () => {
  const backend = createBackend();
  const configuration = createDeferred();
  backend.configure = async (input) => {
    backend.calls.push(`configure:${input.appUserId ?? "anonymous"}`);
    await configuration.promise;
  };
  const identity = coordinator(backend, 5);

  const configure = () => runNoopRead(identity, "configuration");
  await expect(configure()).rejects.toThrow(
    "RevenueCat configuration timed out after 5ms",
  );
  await expect(configure()).rejects.toThrow(
    "RevenueCat configuration timed out after 5ms",
  );
  expect(backend.calls).toEqual(["configure:anonymous"]);

  configuration.resolve();
  await flushMacrotask();
  await configure();
  expect(backend.calls).toEqual(["configure:anonymous"]);
});

test("a stalled login times out without leaving the caller busy", async () => {
  const backend = createBackend();
  backend.logIn = neverSettles;
  const identity = coordinator(backend, 5);
  await configureAnonymously(identity);

  await expect(identity.identify("user-1")).rejects.toThrow(
    "RevenueCat identification timed out after 5ms",
  );
  let readStarted = false;
  const read = identity.runProviderOperation({
    operation: async () => {
      readStarted = true;
    },
    operationName: "customer read",
  });
  let readRejected = false;
  void read.catch(() => {
    readRejected = true;
  });
  await Promise.resolve();
  expect(readRejected).toBe(true);
  expect(readStarted).toBe(false);
  await expect(read).rejects.toThrow(
    "RevenueCat identification timed out after 5ms",
  );
  await expect(identity.identify("user-2")).rejects.toThrow(
    "RevenueCat identification timed out after 5ms",
  );
});

test("a stalled logout times out without leaving the caller busy", async () => {
  const backend = createBackend();
  backend.logOut = neverSettles;
  const identity = coordinator(backend, 5);
  await identity.identify("user-1");

  await expect(identity.reset()).rejects.toThrow(
    "RevenueCat reset timed out after 5ms",
  );
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
  "rejects an invalid operation timeout: %s",
  (timeoutMs) => {
    expect(() => revenueCatOperationTimeoutMs(timeoutMs)).toThrow(
      "RevenueCat operation timeout must be a positive finite number",
    );
  },
);
