import { expect, mock, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { act, waitFor } from "@testing-library/react";
import { renderGenerateKeyAction } from "../../../test/helpers/providers/identityTestFixtures";

function tearleadsStub(): Tearleads {
  return {
    dispose: () => {},
    events: { clear: () => {} },
    identity: {
      destroy: () => {},
      setKeyPairs: async () => {},
      signingKeyPair: null,
    },
    logError: () => {},
    session: {
      bootstrapLocalRootContainer: async () => {},
      setContext: () => {},
    },
  } as unknown as Tearleads;
}

test("a new identity is stored only after its pre-persist work finished", async () => {
  const persistLocalIdentity = mock(async () => {});
  const { generateKey } = renderGenerateKeyAction({
    persistLocalIdentity,
    tearleads: tearleadsStub(),
  });
  const pending = Promise.withResolvers<void>();
  const beforePersist = mock((_signingFingerprint: string) => pending.promise);

  const generated = generateKey({ beforePersist });
  await waitFor(() => expect(beforePersist).toHaveBeenCalledTimes(1));
  expect(beforePersist.mock.calls[0]?.[0]).toMatch(/^[0-9a-f]{64}$/u);
  expect(persistLocalIdentity).not.toHaveBeenCalled();

  pending.resolve();
  expect(await generated).toBe(true);
  expect(persistLocalIdentity).toHaveBeenCalledTimes(1);
});

test("a run reads as generating until it settles, and a refused call renders nothing", async () => {
  const pending = Promise.withResolvers<void>();
  const { generateKey, latest } = renderGenerateKeyAction({
    persistLocalIdentity: () => pending.promise,
    tearleads: tearleadsStub(),
  });
  expect(latest().generatingKey).toBe(false);

  let generated: Promise<boolean> | undefined;
  act(() => {
    generated = generateKey();
  });
  const running = latest();
  expect(running.generatingKey).toBe(true);

  // An effect that calls again on every render must not cause one by it.
  await act(async () => expect(await generateKey()).toBe(false));
  expect(latest()).toBe(running);

  await act(async () => {
    pending.resolve();
    expect(await generated).toBe(true);
  });
  expect(latest().generatingKey).toBe(false);
});

test.each([
  [
    "closes the previous identity's database before the keys change",
    true,
    "a",
    ["close", "keys"],
  ],
  ["has no database to close for a first identity", true, null, ["keys"]],
  ["leaves the database to the SDK without an engine", false, "a", ["keys"]],
])("a new identity %s", async (_, engineBacked, previous, expected) => {
  const steps: string[] = [];
  const tearleads = tearleadsStub();
  Object.assign(tearleads.identity, {
    setKeyPairs: async () => steps.push("keys"),
    signingFingerprint: previous,
  });
  const { generateKey } = renderGenerateKeyAction({
    clearDatabase: () => steps.push("close"),
    skipLegacyDatabaseBootstrap: engineBacked,
    tearleads,
  });

  expect(await generateKey()).toBe(true);
  expect(steps).toEqual(expected);
});

// #3360: an automatic generation that fails is not retried until reload, so a
// refusal behind another tab's transaction must not end it.
test("a root bootstrap refused as busy runs again and the identity is created", async () => {
  const tearleads = tearleadsStub();
  let refusals = 2;
  const bootstrap = mock(async () => {
    if (refusals > 0) {
      refusals -= 1;
      throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
    }
    return { containerId: "root-container", created: true };
  });
  tearleads.session.bootstrapLocalRootContainer = bootstrap;
  const persistLocalIdentity = mock(async () => {});
  const { generateKey } = renderGenerateKeyAction({
    persistLocalIdentity,
    tearleads,
  });

  expect(await generateKey()).toBe(true);
  expect(bootstrap).toHaveBeenCalledTimes(3);
  expect(persistLocalIdentity).toHaveBeenCalledTimes(1);
});
