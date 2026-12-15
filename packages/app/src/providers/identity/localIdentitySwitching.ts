import {
  createIdentityKeyPackage,
  type IdentityKeyPackage,
  parseIdentityKeyPackage,
  type Tearleads,
} from "@tearleads/client-sdk";
import { bootstrapEngineLocalRootContainer } from "@tearleads/client-sdk/engine-workflows";
import { type MutableRefObject, useCallback, useMemo } from "react";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import {
  logIdentityTransitionPhase,
  logIdentityTransitionResult,
} from "./identityTransitionTrace";
import type { LocalIdentityRepository } from "./localIdentityRegistry";
import {
  assertTransitionIsCurrent,
  type IdentitySwitchDependencies,
  type IdentitySwitchOperation,
  transitionLocalIdentity,
} from "./localIdentityTransition";

export function useCreateLocalIdentity(input: {
  readonly clearDatabase: () => void;
  readonly generateKey: () => Promise<boolean>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly persistSessionBeforeIdentityTransition: () => Promise<void>;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly switchIdentity: (signingFingerprint: string) => Promise<boolean>;
  readonly tearleads: Tearleads;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}): () => Promise<boolean> {
  const {
    clearDatabase,
    generateKey,
    generationInFlight,
    persistSessionBeforeIdentityTransition,
    setTransitionInFlight,
    switchIdentity,
    tearleads,
    transitionInFlightRef,
  } = input;

  return useCallback(async () => {
    if (generationInFlight.current || transitionInFlightRef.current) {
      return false;
    }

    const previousSigningFingerprint = tearleads.identity.signingFingerprint;
    let previousSession = { ...tearleads.session.snapshot };
    let created = false;
    transitionInFlightRef.current = true;
    setTransitionInFlight(true);
    generationInFlight.current = true;
    try {
      await persistSessionBeforeIdentityTransition();
      previousSession = { ...tearleads.session.snapshot };
      prepareForIdentityTransition(tearleads);
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingKeyPair: null,
      });
      clearDatabase();
      generationInFlight.current = false;
      created = await generateKey();
    } catch (error: unknown) {
      tearleads.logError("Failed to create a local identity", error);
    } finally {
      generationInFlight.current = false;
      transitionInFlightRef.current = false;
      setTransitionInFlight(false);
    }

    if (!created && previousSigningFingerprint) {
      const restored = await switchIdentity(previousSigningFingerprint);
      if (restored) {
        tearleads.session.setContext(previousSession);
      }
    }
    return created;
  }, [
    clearDatabase,
    generateKey,
    generationInFlight,
    persistSessionBeforeIdentityTransition,
    setTransitionInFlight,
    switchIdentity,
    tearleads,
    transitionInFlightRef,
  ]);
}

async function switchLocalIdentity(
  input: IdentitySwitchOperation & {
    readonly localPersistence: LocalIdentityRepository;
  },
): Promise<boolean> {
  let target: IdentityKeyPackage | null;
  try {
    target = await input.localPersistence.findKeyPackage(
      input.signingFingerprint,
    );
    assertTransitionIsCurrent(input);
    if (!target) {
      throw new Error("Selected local identity was not found.");
    }
    logIdentityTransitionPhase(
      input.tearleads,
      input.generationId,
      input.kind,
      "target-loaded",
    );
  } catch (error: unknown) {
    input.tearleads.logError("Failed to switch local identity", error);
    logIdentityTransitionResult(
      input.tearleads,
      input.generationId,
      input.kind,
      { rollback: "not-needed", status: "failed" },
    );
    return false;
  }

  const switched = await transitionLocalIdentity(input, target, () =>
    input.localPersistence.setActive(input.signingFingerprint),
  );
  if (switched) {
    input.tearleads.log(`Switched local identity: ${input.signingFingerprint}`);
  }
  return switched;
}

// One object per distinct set of dependencies: a transition receives all of
// them, and the callbacks that start one keep their identity until one changes.
function useIdentitySwitchDependencies(
  input: IdentitySwitchDependencies,
): IdentitySwitchDependencies {
  const {
    clearDatabase,
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    getEngineClient,
    localPersistence,
    onIdentitiesChanged,
    persistSessionBeforeIdentityTransition,
    setTransitionInFlight,
    skipLegacyDatabaseBootstrap,
    tearleads,
    transitionInFlightRef,
  } = input;
  return useMemo(
    () => ({
      clearDatabase,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      getEngineClient,
      localPersistence,
      onIdentitiesChanged,
      persistSessionBeforeIdentityTransition,
      setTransitionInFlight,
      skipLegacyDatabaseBootstrap,
      tearleads,
      transitionInFlightRef,
    }),
    [
      clearDatabase,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      getEngineClient,
      localPersistence,
      onIdentitiesChanged,
      persistSessionBeforeIdentityTransition,
      setTransitionInFlight,
      skipLegacyDatabaseBootstrap,
      tearleads,
      transitionInFlightRef,
    ],
  );
}

export function useSwitchLocalIdentity(
  input: IdentitySwitchDependencies,
): (signingFingerprint: string) => Promise<boolean> {
  const dependencies = useIdentitySwitchDependencies(input);
  const {
    generationIdRef,
    generationInFlight,
    localPersistence,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = dependencies;

  return useCallback(
    async (signingFingerprint: string) => {
      if (tearleads.identity.signingFingerprint === signingFingerprint) {
        return true;
      }
      if (
        !localPersistence ||
        generationInFlight.current ||
        transitionInFlightRef.current
      ) {
        return false;
      }

      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;
      generationInFlight.current = true;
      logIdentityTransitionPhase(tearleads, generationId, "switch", "started");
      try {
        return await switchLocalIdentity({
          ...dependencies,
          generationId,
          kind: "switch",
          localPersistence,
          signingFingerprint,
        });
      } finally {
        if (generationIdRef.current === generationId) {
          generationInFlight.current = false;
        }
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      dependencies,
      generationIdRef,
      generationInFlight,
      localPersistence,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
}

async function validateIdentityKeyPackage(
  keyPackage: unknown,
): Promise<IdentityKeyPackage> {
  const parsed = await parseIdentityKeyPackage(keyPackage);
  return createIdentityKeyPackage({
    encapsulationKeyPair: parsed.encapsulationKeyPair,
    rootIdentity: parsed.rootIdentity,
    seedPhrase: parsed.package.version === 1 ? parsed.package.seedPhrase : null,
    signingFingerprint: parsed.rootIdentity.signingFingerprint,
    signingKeyPair: parsed.signingKeyPair,
  });
}

async function bootstrapImportedIdentityRoot(
  dependencies: IdentitySwitchDependencies,
  signingFingerprint: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (dependencies.skipLegacyDatabaseBootstrap) {
    const activeEngineClient =
      dependencies.getEngineClient?.(signingFingerprint) ?? null;
    if (activeEngineClient) {
      await bootstrapEngineLocalRootContainer(
        activeEngineClient,
        dependencies.tearleads,
        isCurrent,
      );
    }
    return;
  }
  await dependencies.tearleads.session.bootstrapLocalRootContainer();
}

export function useImportLocalIdentity(
  input: IdentitySwitchDependencies,
): (keyPackage: unknown) => Promise<boolean> {
  const dependencies = useIdentitySwitchDependencies(input);
  const {
    generationIdRef,
    generationInFlight,
    localPersistence,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = dependencies;

  return useCallback(
    async (keyPackage: unknown) => {
      if (generationInFlight.current || transitionInFlightRef.current) {
        return false;
      }

      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;
      generationInFlight.current = true;
      logIdentityTransitionPhase(tearleads, generationId, "import", "started");
      try {
        const target = await validateIdentityKeyPackage(keyPackage);
        const operation: IdentitySwitchOperation = {
          ...dependencies,
          generationId,
          kind: "import",
          signingFingerprint: target.signingFingerprint,
        };
        assertTransitionIsCurrent(operation);
        logIdentityTransitionPhase(
          tearleads,
          generationId,
          "import",
          "target-loaded",
        );
        const imported = await transitionLocalIdentity(
          operation,
          target,
          () =>
            localPersistence
              ? localPersistence.upsert(target)
              : Promise.resolve([]),
          () =>
            bootstrapImportedIdentityRoot(
              dependencies,
              target.signingFingerprint,
              () => generationIdRef.current === generationId,
            ),
        );
        if (imported) {
          tearleads.log(
            `Imported local identity: ${target.signingFingerprint}`,
          );
        }
        return imported;
      } catch (error: unknown) {
        tearleads.logError("Failed to import local identity", error);
        logIdentityTransitionResult(tearleads, generationId, "import", {
          rollback: "not-needed",
          status: "failed",
        });
        return false;
      } finally {
        if (generationIdRef.current === generationId) {
          generationInFlight.current = false;
        }
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      dependencies,
      generationIdRef,
      generationInFlight,
      localPersistence,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
}
