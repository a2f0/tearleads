import { expect, test } from "bun:test";
import { createIdentityKeyPackage } from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { renderHook } from "@testing-library/react";
import { testEngineIdentityKeys } from "../../../test/helpers/engine/testEngineIdentityKeys";
import {
  createIdentitySessionSnapshot,
  createIdentityTransitionRefs,
  createQuietTestTearleads,
  renderImportLocalIdentityAction,
  renderSwitchLocalIdentityAction,
} from "../../../test/helpers/providers/identityTestFixtures";
import type { LocalIdentityRepository } from "./localIdentityRegistry";
import { useCreateLocalIdentity } from "./localIdentitySwitching";

function expectSwitchTransitionLogs(
  logs: readonly string[],
  tail: readonly string[],
): void {
  expect(
    logs.filter((message) => message.startsWith("identity transition")),
  ).toEqual([
    "identity transition generation=1 kind=switch phase=started",
    "identity transition generation=1 kind=switch phase=target-loaded",
    "identity transition generation=1 kind=switch phase=session-persisted",
    "identity transition generation=1 kind=switch phase=runtime-prepared",
    "identity transition generation=1 kind=switch phase=database-wait-started",
    ...tail,
  ]);
}

async function createKeyPackage() {
  const source = createQuietTestTearleads();
  await source.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  return await source.identity.exportKeyPackage();
}

test("failed identity creation returns to the previous identity", async () => {
  const identityA = await createKeyPackage();
  const tearleads = createQuietTestTearleads();
  await tearleads.identity.importKeyPackage(identityA);
  const identityASession = createIdentitySessionSnapshot();
  tearleads.session.setContext(identityASession);
  const switchedFingerprints: string[] = [];
  const { generationInFlight, transitionInFlightRef } =
    createIdentityTransitionRefs();
  const view = renderHook(() =>
    useCreateLocalIdentity({
      clearDatabase: () => undefined,
      generateKey: async () => false,
      generationInFlight,
      persistSessionBeforeIdentityTransition: async () => undefined,
      setTransitionInFlight: () => undefined,
      switchIdentity: async (signingFingerprint) => {
        switchedFingerprints.push(signingFingerprint);
        await tearleads.identity.importKeyPackage(identityA);
        return true;
      },
      tearleads,
      transitionInFlightRef,
    }),
  );

  expect(await view.result.current()).toBe(false);
  expect(switchedFingerprints).toEqual([identityA.signingFingerprint]);
  expect(tearleads.identity.signingFingerprint).toBe(
    identityA.signingFingerprint,
  );
  expect(tearleads.session.snapshot).toEqual(identityASession);
  expect(generationInFlight.current).toBe(false);
  expect(transitionInFlightRef.current).toBe(false);
});

test("failed target startup rolls back the live identity, session, and active selection", async () => {
  const identityA = await createKeyPackage();
  const identityB = await createKeyPackage();
  const logs: string[] = [];
  const tearleads = createQuietTestTearleads(logs);
  await tearleads.identity.importKeyPackage(identityA);
  const identityASession = createIdentitySessionSnapshot();
  tearleads.session.setContext(identityASession);

  const activeSelections: string[] = [];
  const repository = {
    findKeyPackage: async (signingFingerprint: string) =>
      signingFingerprint === identityB.signingFingerprint ? identityB : null,
    setActive: async (signingFingerprint: string) => {
      activeSelections.push(signingFingerprint);
      return [];
    },
  } as unknown as LocalIdentityRepository;
  const ensuredFingerprints: string[] = [];
  const disposedFingerprints: Array<string | null> = [];
  const originalDispose = tearleads.dispose.bind(tearleads);
  tearleads.dispose = () => {
    disposedFingerprints.push(tearleads.identity.signingFingerprint);
    originalDispose();
  };
  let databaseClearCount = 0;
  const { refs, switchIdentity } = renderSwitchLocalIdentityAction({
    clearDatabase: () => {
      databaseClearCount += 1;
    },
    ensureIdentityDatabaseReady: async (signingFingerprint) => {
      ensuredFingerprints.push(signingFingerprint);
      if (signingFingerprint === identityB.signingFingerprint) {
        throw new Error("target database failed");
      }
    },
    localPersistence: repository,
    tearleads,
  });

  expect(await switchIdentity(identityB.signingFingerprint)).toBe(false);

  expect(tearleads.identity.signingFingerprint).toBe(
    identityA.signingFingerprint,
  );
  expect(tearleads.session.snapshot).toEqual(identityASession);
  expect(ensuredFingerprints).toEqual([
    identityB.signingFingerprint,
    identityA.signingFingerprint,
  ]);
  expect(activeSelections).toEqual([identityA.signingFingerprint]);
  expect(disposedFingerprints).toEqual([
    identityA.signingFingerprint,
    identityB.signingFingerprint,
  ]);
  expect(databaseClearCount).toBe(2);
  expect(refs.generationInFlight.current).toBe(false);
  expect(refs.transitionInFlightRef.current).toBe(false);
  expectSwitchTransitionLogs(logs, [
    "identity transition generation=1 kind=switch phase=rollback-started",
    "identity transition generation=1 kind=switch phase=rollback-database-ready",
    "identity transition generation=1 kind=switch result=failed rollback=succeeded",
  ]);
});

test("failed key-package import startup leaves the restored identity uncommitted", async () => {
  const identityA = await createKeyPackage();
  const identityB = await createKeyPackage();
  const tearleads = createQuietTestTearleads();
  await tearleads.identity.importKeyPackage(identityA);
  const identityASession = createIdentitySessionSnapshot();
  tearleads.session.setContext(identityASession);
  const activeSelections: string[] = [];
  let importedIdentityCommitCount = 0;
  const repository = {
    setActive: async (signingFingerprint: string) => {
      activeSelections.push(signingFingerprint);
      return [];
    },
    upsert: async () => {
      importedIdentityCommitCount += 1;
      return [];
    },
  } as unknown as LocalIdentityRepository;
  const { importIdentity } = renderImportLocalIdentityAction({
    ensureIdentityDatabaseReady: async (signingFingerprint) => {
      if (signingFingerprint === identityB.signingFingerprint) {
        throw new Error("target database failed");
      }
    },
    localPersistence: repository,
    tearleads,
  });

  expect(await importIdentity(identityB)).toBe(false);
  expect(tearleads.identity.signingFingerprint).toBe(
    identityA.signingFingerprint,
  );
  expect(tearleads.session.snapshot).toEqual(identityASession);
  expect(importedIdentityCommitCount).toBe(0);
  expect(activeSelections).toEqual([identityA.signingFingerprint]);
});

test("a package whose phrase derives other keys is refused before anything changes", async () => {
  const identityA = await createIdentityKeyPackage(
    await testEngineIdentityKeys.create(),
  );
  const identityB = await createKeyPackage();
  if (identityA.version !== 1 || !identityA.seedPhrase) {
    throw new Error("Expected a seed-phrase root-key package.");
  }
  const tearleads = createQuietTestTearleads();
  await tearleads.identity.importKeyPackage(identityA);
  const changes: string[] = [];
  const { importIdentity } = renderImportLocalIdentityAction({
    clearDatabase: () => changes.push("clear"),
    ensureIdentityDatabaseReady: async () => {
      changes.push("ready");
    },
    onIdentitiesChanged: () => changes.push("listed"),
    tearleads,
  });

  const forged = { ...identityB, seedPhrase: identityA.seedPhrase };
  expect(await importIdentity(forged)).toBe(false);
  expect(tearleads.identity.signingFingerprint).toBe(
    identityA.signingFingerprint,
  );
  expect(changes).toEqual([]);
});

test("key-package import commits only after database readiness and bootstrap", async () => {
  const identityA = await createKeyPackage();
  const identityB = await createKeyPackage();
  const tearleads = createQuietTestTearleads();
  await tearleads.identity.importKeyPackage(identityA);
  const operationOrder: string[] = [];
  Reflect.set(tearleads.session, "bootstrapLocalRootContainer", async () => {
    operationOrder.push("bootstrap");
    return { containerId: "root-b", created: true };
  });
  const repository = {
    setActive: async () => [],
    upsert: async () => {
      operationOrder.push("commit");
      return [];
    },
  } as unknown as LocalIdentityRepository;
  const { importIdentity } = renderImportLocalIdentityAction({
    ensureIdentityDatabaseReady: async () => {
      operationOrder.push("ready");
    },
    localPersistence: repository,
    tearleads,
  });

  expect(await importIdentity(identityB)).toBe(true);
  expect(tearleads.identity.signingFingerprint).toBe(
    identityB.signingFingerprint,
  );
  expect(operationOrder).toEqual(["ready", "bootstrap", "commit"]);
});

test("active selection is committed only after the target database is ready", async () => {
  const identityA = await createKeyPackage();
  const identityB = await createKeyPackage();
  const logs: string[] = [];
  const tearleads = createQuietTestTearleads(logs);
  await tearleads.identity.importKeyPackage(identityA);
  const operationOrder: string[] = [];
  const repository = {
    findKeyPackage: async () => identityB,
    setActive: async (signingFingerprint: string) => {
      operationOrder.push(`active:${signingFingerprint}`);
      return [];
    },
  } as unknown as LocalIdentityRepository;
  const { switchIdentity } = renderSwitchLocalIdentityAction({
    ensureIdentityDatabaseReady: async (signingFingerprint) => {
      operationOrder.push(`ready:${signingFingerprint}`);
    },
    localPersistence: repository,
    tearleads,
  });

  expect(await switchIdentity(identityB.signingFingerprint)).toBe(true);
  expect(operationOrder).toEqual([
    `ready:${identityB.signingFingerprint}`,
    `active:${identityB.signingFingerprint}`,
  ]);
  expectSwitchTransitionLogs(logs, [
    "identity transition generation=1 kind=switch phase=database-ready",
    "identity transition generation=1 kind=switch result=succeeded",
  ]);
});
