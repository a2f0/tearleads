import { afterEach, expect, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../test/helpers/deferred";
import {
  createIdentityTransitionRefs,
  createQuietTestTearleads,
  createTestIdentityRepository,
  renderGenerateKeyAction,
} from "../../../test/helpers/providers/identityTestFixtures";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";
import { useLocalIdentityRestore } from "./localIdentityPersistence";
import type { LocalIdentityRepository } from "./localIdentityRegistry";

afterEach(cleanup);

test("identity generation stays in flight until registry persistence finishes", async () => {
  const persistenceStarted = createDeferred();
  const releasePersistence = createDeferred();
  const tearleads = createQuietTestTearleads();
  Reflect.set(tearleads.session, "bootstrapLocalRootContainer", async () => ({
    containerId: "root",
    created: true,
  }));

  const { generateKey, refs } = renderGenerateKeyAction({
    persistLocalIdentity: async () => {
      persistenceStarted.resolve();
      await releasePersistence.promise;
    },
    tearleads,
  });

  const generation = generateKey();
  await persistenceStarted.promise;
  let generationSettled = false;
  void generation.then(() => {
    generationSettled = true;
  });

  expect(refs.generationInFlight.current).toBe(true);
  expect(generationSettled).toBe(false);
  expect(await generateKey()).toBe(false);

  releasePersistence.resolve();
  expect(await generation).toBe(true);
  expect(refs.generationInFlight.current).toBe(false);
  tearleads.dispose();
});

test("generates an identity key pair with the network down (offline)", async () => {
  // Key generation is purely local — seed -> key pair -> fingerprint -> local DB
  // -> local persistence — so it must succeed with no connectivity. Registration
  // is the only networked step and is deliberately separate. Guard that by
  // running the real generation with fetch forced to fail like an offline
  // WebView, asserting a key pair is produced and that generation makes no
  // network request at all.
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetchCalls += 1;
    return Promise.reject(new TypeError("Failed to fetch"));
    // `typeof fetch` carries extra members (e.g. preconnect); cast through
    // unknown since this arg-ignoring stub only needs to be callable.
  }) as unknown as typeof globalThis.fetch;

  try {
    const tearleads = createQuietTestTearleads();
    Reflect.set(tearleads.session, "bootstrapLocalRootContainer", async () => ({
      containerId: "root",
      created: true,
    }));

    const { generateKey } = renderGenerateKeyAction({ tearleads });

    expect(await generateKey()).toBe(true);
    expect(tearleads.identity.signingKeyPair).not.toBeNull();
    expect(tearleads.identity.encapsulationKeyPair).not.toBeNull();
    expect(fetchCalls).toBe(0);
    tearleads.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("persisted identity restore completes after its key import rerenders", async () => {
  const { repository } = createTestIdentityRepository({
    namespace: "restore-rerender-test",
  });
  const source = createQuietTestTearleads();
  await source.identity.importSeedPhrase(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(0xab)),
  );
  const keyPackage = await source.identity.exportKeyPackage();
  await repository.upsert(keyPackage);

  const target = createQuietTestTearleads();
  const { generationIdRef, generationInFlight } =
    createIdentityTransitionRefs();
  const view = renderHook(() => {
    useTearleadsStoreSnapshot(target.identity);
    return useLocalIdentityRestore({
      generationIdRef,
      generationInFlight,
      localPersistence: repository,
      tearleads: target,
    });
  });

  await waitFor(() => {
    expect(view.result.current.restoreSettled).toBe(true);
    expect(view.result.current.restoredFingerprint).toBe(
      keyPackage.signingFingerprint,
    );
  });
  expect(target.identity.signingFingerprint).toBe(
    keyPackage.signingFingerprint,
  );
  expect(generationInFlight.current).toBe(false);

  source.dispose();
  target.dispose();
});

test("unlock reloads identity choices without replacing the live identity", async () => {
  const { repository } = createTestIdentityRepository({
    namespace: "unlock-registry-test",
  });
  const identityA = createQuietTestTearleads();
  const identityB = createQuietTestTearleads();
  await identityA.identity.importSeedPhrase(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(0xab)),
  );
  await identityB.identity.importSeedPhrase(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(0xcd)),
  );
  const keyPackageA = await identityA.identity.exportKeyPackage();
  const keyPackageB = await identityB.identity.exportKeyPackage();
  await repository.upsert(keyPackageA);
  await repository.upsert(keyPackageB);

  const { generationIdRef, generationInFlight } =
    createIdentityTransitionRefs();
  const view = renderHook(
    ({ localPersistence }) =>
      useLocalIdentityRestore({
        generationIdRef,
        generationInFlight,
        localPersistence,
        tearleads: identityA,
      }),
    {
      initialProps: {
        localPersistence: null as LocalIdentityRepository | null,
      },
    },
  );

  await waitFor(() => expect(view.result.current.restoreSettled).toBe(true));
  view.rerender({ localPersistence: repository });
  await waitFor(() => {
    expect(view.result.current.restoreSettled).toBe(true);
    expect(
      view.result.current.identities.map(
        (identity) => identity.signingFingerprint,
      ),
    ).toEqual([keyPackageA.signingFingerprint, keyPackageB.signingFingerprint]);
  });
  expect(identityA.identity.signingFingerprint).toBe(
    keyPackageA.signingFingerprint,
  );

  identityA.dispose();
  identityB.dispose();
});
