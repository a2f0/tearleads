import { expect, test } from "bun:test";
import {
  captureRejection,
  createCoordinator as coordinator,
  createRecordingBackend as createBackend,
  createGate,
  flushMacrotask,
  neverSettles,
  pauseLogin,
  runNoopRead,
  startGatedCheckout,
} from "../../../test/helpers/client/revenueCatFakes";
import {
  RevenueCatCheckoutAbandonedError,
  RevenueCatCheckoutIdentityPendingError,
  RevenueCatOperationTimeoutError,
} from "./revenueCatErrors";

test("checkout blocks identity changes but not provider reads", async () => {
  const { backend, checkout, identity, purchasing } = await startGatedCheckout({
    result: "purchased",
  });

  await identity.identify("user-1");
  const read = identity.runProviderOperation({
    operation: async () => "read",
    operationName: "test read",
  });
  const identifying = identity.identify("user-2");
  let laterReadStarted = false;
  const laterRead = identity.runProviderOperation({
    operation: async () => {
      laterReadStarted = true;
    },
    operationName: "later read",
  });
  expect(await read).toBe("read");
  await Promise.resolve();
  expect(backend.calls).toEqual(["configure:user-1"]);
  expect(laterReadStarted).toBe(false);

  checkout.release.resolve();
  expect(await purchasing).toBe("purchased");
  await Promise.all([identifying, laterRead]);
  expect(backend.calls).toEqual(["configure:user-1", "login:user-2"]);
  expect(laterReadStarted).toBe(true);
});

test("a restore waits only for identity changes pending at reservation", async () => {
  const backend = createBackend();
  const firstLogin = pauseLogin(backend, { matchUserId: "user-2" });
  const restore = createGate();
  const identity = coordinator(backend);
  await identity.identify("user-1");
  const firstIdentity = identity.identify("user-2");
  await firstLogin.started.promise;

  const restoring = identity.runProviderOperation({
    usesCheckoutSettlementTimeout: true,
    operation: async () => {
      backend.calls.push("restore");
      await restore.wait();
    },
    operationName: "restore",
    waitForCheckout: true,
  });
  const laterIdentity = identity.identify("user-3");
  firstLogin.release.resolve();

  await restore.started.promise;
  expect(backend.calls).toEqual([
    "configure:user-1",
    "login:user-2",
    "restore",
  ]);
  restore.release.resolve();
  await Promise.all([firstIdentity, restoring, laterIdentity]);
  expect(backend.calls).toEqual([
    "configure:user-1",
    "login:user-2",
    "restore",
    "login:user-3",
  ]);
});

test("a buyer-paced checkout keeps a waiting identity retryable", async () => {
  const { checkout, identity, purchasing } = await startGatedCheckout({
    timeoutMs: 5,
  });

  await expect(identity.identify("user-2")).rejects.toMatchObject({
    restartRequired: false,
  });
  const customerRead = runNoopRead(identity, "customer read");
  await expect(customerRead).rejects.toBeInstanceOf(
    RevenueCatOperationTimeoutError,
  );
  await expect(customerRead).rejects.toMatchObject({ restartRequired: false });

  checkout.release.resolve();
  await purchasing;
  await flushMacrotask();
  await runNoopRead(identity, "settled read");
});

test("a late identity mutation stall promotes restart guidance", async () => {
  const backend = createBackend();
  const login = pauseLogin(backend, { recordCall: false });
  const { checkout, identity, purchasing } = await startGatedCheckout({
    backend,
    timeoutMs: 5,
  });

  await expect(identity.identify("user-2")).rejects.toMatchObject({
    restartRequired: false,
  });
  checkout.release.resolve();
  await purchasing;
  await login.started.promise;
  await flushMacrotask(10);
  await expect(runNoopRead(identity, "stalled read")).rejects.toMatchObject({
    restartRequired: true,
  });

  login.release.resolve();
  await flushMacrotask();
  await runNoopRead(identity, "settled read");
});

test("a queued provider stall eventually promotes restart guidance", async () => {
  const backend = createBackend();
  const restore = createGate();
  const read = createGate();
  const identity = coordinator(backend, 5);
  await identity.identify("user-1");
  const restoring = identity.runProviderOperation({
    usesCheckoutSettlementTimeout: true,
    operation: () => restore.wait(),
    operationName: "restore",
  });
  await restore.started.promise;
  const queuedRead = identity.runProviderOperation({
    operation: () => read.wait(),
    operationName: "queued read",
  });

  await expect(queuedRead).rejects.toMatchObject({ restartRequired: false });
  restore.release.resolve();
  await restoring;
  await read.started.promise;
  await flushMacrotask(10);
  await expect(runNoopRead(identity, "stalled read")).rejects.toMatchObject({
    restartRequired: true,
  });

  read.release.resolve();
  await flushMacrotask();
  await runNoopRead(identity, "settled read");
});

test("a failed checkout releases its identity gate", async () => {
  const backend = createBackend();
  const identity = coordinator(backend);
  await identity.identify("user-1");

  const purchasing = identity.runCheckout({
    operation: async () => {
      throw new Error("purchase failed");
    },
  });
  const identifying = identity.identify("user-2");

  await expect(purchasing).rejects.toThrow("purchase failed");
  await identifying;
  expect(backend.calls).toEqual(["configure:user-1", "login:user-2"]);
});

test("abort wins over a pending configuration failure", async () => {
  const backend = createBackend();
  const configuration = createGate();
  backend.configure = () => configuration.wait();
  const abortController = new AbortController();
  const identity = coordinator(backend);
  const purchasing = identity.runCheckout({
    abortSignal: abortController.signal,
    operation: async () => undefined,
  });
  await configuration.started.promise;

  abortController.abort();
  configuration.release.reject(new Error("configuration failed"));

  await expect(purchasing).rejects.toBeInstanceOf(
    RevenueCatCheckoutAbandonedError,
  );
});

test("native abort keeps identity gated until the store settles", async () => {
  const abortController = new AbortController();
  const { backend, checkout, identity, purchasing } = await startGatedCheckout({
    abortSignal: abortController.signal,
  });

  const identifying = identity.identify("user-2");
  abortController.abort();
  await Promise.resolve();
  expect(backend.calls).toEqual(["configure:user-1"]);

  checkout.release.resolve();
  await Promise.all([purchasing, identifying]);
  expect(backend.calls).toEqual(["configure:user-1", "login:user-2"]);
});

test("a second checkout waits until the active store sheet settles", async () => {
  const { checkout, identity, purchasing } = await startGatedCheckout();
  let secondStarts = 0;

  await expect(
    identity.runCheckout({
      operation: async () => {
        secondStarts += 1;
      },
    }),
  ).rejects.toBeInstanceOf(RevenueCatCheckoutIdentityPendingError);
  expect(secondStarts).toBe(0);

  checkout.release.resolve();
  await purchasing;
  await identity.runCheckout({
    operation: async () => {
      secondStarts += 1;
    },
  });
  expect(secondStarts).toBe(1);
});

test("a lost checkout callback eventually requires restart", async () => {
  const backend = createBackend();
  const identity = coordinator(backend, 1_000, 5);
  await identity.identify("user-1");

  const error = await captureRejection(
    identity.runCheckout({ operation: () => neverSettles<void>() }),
  );
  expect(error).toBeInstanceOf(RevenueCatOperationTimeoutError);
  expect(error).toMatchObject({
    operationName: "checkout settlement",
    restartRequired: true,
  });
  await expect(identity.identify("user-2")).rejects.toMatchObject({
    operationName: "checkout settlement",
    restartRequired: true,
  });
});

test("abort before checkout registration skips preparation and mounting", async () => {
  const backend = createBackend();
  const blocker = createGate();
  const abortController = new AbortController();
  const identity = coordinator(backend);
  await identity.identify("user-1");
  const blocking = identity.runProviderOperation({
    operation: () => blocker.wait(),
    operationName: "blocker",
  });
  await blocker.started.promise;
  let checkoutStarts = 0;
  let preparationStarts = 0;
  const purchasing = identity.runCheckout({
    abortSignal: abortController.signal,
    operation: async () => {
      checkoutStarts += 1;
    },
    prepare: async () => {
      preparationStarts += 1;
    },
  });
  const identifying = identity.identify("user-2");
  abortController.abort();
  blocker.release.resolve();
  await blocking;
  await expect(purchasing).rejects.toBeInstanceOf(
    RevenueCatCheckoutAbandonedError,
  );
  await identifying;
  expect(checkoutStarts).toBe(0);
  expect(preparationStarts).toBe(0);
});

test("a provider timeout prevents an orphan checkout sheet", async () => {
  const backend = createBackend();
  const blocker = createGate();
  const identity = coordinator(backend, 5);
  await identity.identify("user-1");
  const blocking = identity.runProviderOperation({
    operation: () => blocker.wait(),
    operationName: "blocker",
  });
  await blocker.started.promise;
  await expect(blocking).rejects.toThrow(
    "RevenueCat blocker timed out after 5ms",
  );

  let checkoutStarts = 0;
  await expect(
    identity.runCheckout({
      operation: async () => {
        checkoutStarts += 1;
      },
    }),
  ).rejects.toThrow("RevenueCat blocker timed out after 5ms");
  blocker.release.resolve();
  await flushMacrotask();
  await runNoopRead(identity, "settlement", { requiresKnownIdentity: false });
  expect(checkoutStarts).toBe(0);
});
