import { afterEach, expect, test } from "bun:test";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
} from "@tearleads/crypto";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderDatabaseProvider } from "../../../test/helpers/databaseProviderTestHarness";
import { createReusableSQLiteRuntimeFactory } from "../../../test/helpers/databaseRuntimeFactories";

afterEach(cleanup);

async function installTestIdentity(
  getTearleads: ReturnType<typeof renderDatabaseProvider>["getTearleads"],
): Promise<string> {
  const seedPhrase = createIdentitySeedPhrase();
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  await getTearleads().identity.setKeyPairs({
    encapsulationKeyPair,
    seedPhrase,
    signingKeyPair,
  });
  const fingerprint = getTearleads().identity.signingFingerprint;
  if (!fingerprint) {
    throw new Error("Expected a signing fingerprint after setKeyPairs.");
  }
  return fingerprint;
}

test("clearing the active identity closes and renews a ready reusable worker", async () => {
  const runtimeFactory = createReusableSQLiteRuntimeFactory();
  const view = renderDatabaseProvider({
    createSQLiteRuntime: runtimeFactory.createSQLiteRuntime,
    reuseDatabaseWorker: true,
  });

  try {
    await view.controlsReady.promise;
    const fingerprint = await act(() => installTestIdentity(view.getTearleads));
    await act(async () => {
      await view.getControls().ensureIdentityReady(fingerprint);
    });
    expect(view.getControls().status).toBe("ready");

    act(() => {
      view.getTearleads().identity.destroy();
    });
    await waitFor(() => {
      expect(view.getControls().status).toBe("idle");
      expect(runtimeFactory.getStats().renewCount).toBe(1);
    });
    expect(runtimeFactory.getStats()).toMatchObject({
      closeCount: 1,
      createCount: 1,
      renewCount: 1,
      terminateCount: 0,
    });
  } finally {
    view.unmount();
  }
});

test("clearing the active identity mid-boot terminates the worker and leaves the waiter unsettled", async () => {
  const runtimeFactory = createReusableSQLiteRuntimeFactory({
    deferFirstInit: true,
  });
  const view = renderDatabaseProvider({
    createSQLiteRuntime: runtimeFactory.createSQLiteRuntime,
    reuseDatabaseWorker: true,
  });

  try {
    await view.controlsReady.promise;
    const fingerprint = await act(() => installTestIdentity(view.getTearleads));
    let settled = false;
    act(() => {
      void view
        .getControls()
        .ensureIdentityReady(fingerprint)
        .then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
    });
    await waitFor(() => {
      expect(runtimeFactory.getStats().initCount).toBe(1);
    });

    act(() => {
      view.getTearleads().identity.destroy();
    });
    await waitFor(() => {
      expect(runtimeFactory.getStats().terminateCount).toBe(1);
    });

    await act(async () => {
      runtimeFactory.releaseFirstInit();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.getControls().status).toBe("idle");
    expect(settled).toBe(false);
  } finally {
    runtimeFactory.releaseFirstInit();
    view.unmount();
  }
});
