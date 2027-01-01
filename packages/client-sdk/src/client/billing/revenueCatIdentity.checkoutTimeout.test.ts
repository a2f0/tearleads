import { expect, test } from "bun:test";
import {
  captureRejection,
  createCoordinator as coordinator,
  createRecordingBackend as createBackend,
  flushMacrotask,
  pauseLogin,
  startGatedCheckout,
} from "../../../test/helpers/client/revenueCatFakes";

const settlementTimeoutError = {
  operationName: "checkout settlement",
  restartRequired: true,
};

test("a checkout timeout rejects an already-queued identity change", async () => {
  const { backend, checkout, identity, purchasing } = await startGatedCheckout({
    checkoutSettlementTimeoutMs: 5,
    timeoutMs: 1_000,
  });

  const queuedIdentityError = captureRejection(identity.identify("user-2"));
  await expect(purchasing).rejects.toMatchObject(settlementTimeoutError);
  expect(await queuedIdentityError).toMatchObject(settlementTimeoutError);
  expect(backend.calls).toEqual(["configure:user-1"]);

  checkout.release.resolve();
  await flushMacrotask();
  await identity.identify("user-2");
  expect(backend.calls).toEqual(["configure:user-1", "login:user-2"]);
});

test("a checkout timeout rejects an already-queued restore", async () => {
  const { checkout, identity, purchasing } = await startGatedCheckout({
    checkoutSettlementTimeoutMs: 5,
    timeoutMs: 1_000,
  });
  let restoreStarts = 0;
  const restoreError = captureRejection(
    identity.runProviderOperation({
      operation: async () => {
        restoreStarts += 1;
      },
      operationName: "restore",
      waitForCheckout: true,
    }),
  );

  await expect(purchasing).rejects.toMatchObject(settlementTimeoutError);
  expect(await restoreError).toMatchObject(settlementTimeoutError);
  expect(restoreStarts).toBe(0);

  checkout.release.resolve();
  await flushMacrotask();
  await identity.runProviderOperation({
    operation: async () => {
      restoreStarts += 1;
    },
    operationName: "restore retry",
    waitForCheckout: true,
  });
  expect(restoreStarts).toBe(1);
});

test("a customer read keeps its FIFO position between identities", async () => {
  const backend = createBackend();
  const login = pauseLogin(backend, { matchUserId: "user-2" });
  const identity = coordinator(backend);
  await identity.identify("user-1");
  const firstIdentity = identity.identify("user-2");
  await login.started.promise;
  const read = identity.runProviderOperation({
    operation: async () => {
      backend.calls.push("read");
    },
    operationName: "customer read",
  });
  const laterIdentity = identity.identify("user-3");

  login.release.resolve();
  await Promise.all([firstIdentity, read, laterIdentity]);
  expect(backend.calls).toEqual([
    "configure:user-1",
    "login:user-2",
    "read",
    "login:user-3",
  ]);
});
