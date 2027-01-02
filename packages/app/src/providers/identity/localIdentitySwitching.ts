import type {
  EngineIdentityKeys,
  IdentityKeyPackage,
} from "@tearleads/client-sdk";
import { bootstrapEngineLocalRootContainer } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useMemo } from "react";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import { logIdentityTransitionPhase } from "./identityTransitionTrace";
import type { LocalIdentityRepository } from "./localIdentityRegistry";
import {
  assertTransitionIsCurrent,
  type IdentitySwitchDependencies,
  type IdentitySwitchOperation,
  reportFailureBeforeTransition,
  transitionLocalIdentity,
} from "./localIdentityTransition";

export function useCreateLocalIdentity(
  input: Pick<
    IdentitySwitchDependencies,
    | "clearDatabase"
    | "generationInFlight"
    | "persistSessionBeforeIdentityTransition"
    | "setTransitionInFlight"
    | "tearleads"
    | "transitionInFlightRef"
  > & {
    readonly generateKey: () => Promise<boolean>;
    readonly switchIdentity: (signingFingerprint: string) => Promise<boolean>;
  },
): () => Promise<boolean> {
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
    logIdentityTransitionPhase(input, "target-loaded");
  } catch (error: unknown) {
    reportFailureBeforeTransition(
      input,
      "Failed to switch local identity",
      error,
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
export function useIdentitySwitchDependencies(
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

/**
 * Runs a change of the active identity, or refuses while another one runs. A
 * newer change can supersede this one, and then holds `generationInFlight`.
 */
async function runIdentityTransition(
  dependencies: IdentitySwitchDependencies,
  kind: IdentitySwitchOperation["kind"],
  run: (generationId: number) => Promise<boolean>,
): Promise<boolean> {
  const {
    generationIdRef,
    generationInFlight,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = dependencies;
  if (generationInFlight.current || transitionInFlightRef.current) {
    return false;
  }

  transitionInFlightRef.current = true;
  setTransitionInFlight(true);
  const generationId = generationIdRef.current + 1;
  generationIdRef.current = generationId;
  generationInFlight.current = true;
  logIdentityTransitionPhase({ generationId, kind, tearleads }, "started");
  try {
    return await run(generationId);
  } finally {
    if (generationIdRef.current === generationId) {
      generationInFlight.current = false;
    }
    transitionInFlightRef.current = false;
    setTransitionInFlight(false);
  }
}

export function useSwitchLocalIdentity(
  input: IdentitySwitchDependencies,
): (signingFingerprint: string) => Promise<boolean> {
  const dependencies = useIdentitySwitchDependencies(input);

  return useCallback(
    async (signingFingerprint: string) => {
      const { localPersistence, tearleads } = dependencies;
      if (tearleads.identity.signingFingerprint === signingFingerprint) {
        return true;
      }
      if (!localPersistence) {
        return false;
      }
      return runIdentityTransition(dependencies, "switch", (generationId) =>
        switchLocalIdentity({
          ...dependencies,
          generationId,
          kind: "switch",
          localPersistence,
          signingFingerprint,
        }),
      );
    },
    [dependencies],
  );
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

async function importLocalIdentity(
  dependencies: IdentitySwitchDependencies,
  generationId: number,
  target: IdentityKeyPackage,
): Promise<boolean> {
  const { generationIdRef, localPersistence, tearleads } = dependencies;
  const { signingFingerprint } = target;
  const operation: IdentitySwitchOperation = {
    ...dependencies,
    generationId,
    kind: "import",
    signingFingerprint,
  };
  assertTransitionIsCurrent(operation);
  logIdentityTransitionPhase(operation, "target-loaded");
  const imported = await transitionLocalIdentity(
    operation,
    target,
    () =>
      localPersistence ? localPersistence.upsert(target) : Promise.resolve([]),
    () =>
      bootstrapImportedIdentityRoot(
        dependencies,
        signingFingerprint,
        () => generationIdRef.current === generationId,
      ),
  );
  if (imported) {
    tearleads.log(`Imported local identity: ${signingFingerprint}`);
  }
  return imported;
}

export function useImportLocalIdentity(
  input: IdentitySwitchDependencies & {
    readonly identityKeys: Pick<EngineIdentityKeys, "checkPackage">;
  },
): (keyPackage: unknown) => Promise<boolean> {
  const { identityKeys } = input;
  const dependencies = useIdentitySwitchDependencies(input);

  return useCallback(
    (keyPackage: unknown) =>
      runIdentityTransition(dependencies, "import", async (generationId) => {
        try {
          const target = await identityKeys.checkPackage(keyPackage);
          return await importLocalIdentity(dependencies, generationId, target);
        } catch (error: unknown) {
          reportFailureBeforeTransition(
            { generationId, kind: "import", tearleads: dependencies.tearleads },
            "Failed to import local identity",
            error,
          );
          return false;
        }
      }),
    [dependencies, identityKeys],
  );
}
