import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createIdentityKeyPackage,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { cleanup } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import { testEngineIdentityKeys } from "../../../test/helpers/engine/testEngineIdentityKeys";
import {
  renderImportLocalIdentityAction,
  renderSwitchLocalIdentityAction,
} from "../../../test/helpers/providers/identityTestFixtures";
import type { LocalIdentityRepository } from "./localIdentityRegistry";

afterEach(() => cleanup());

const createPackage = async () =>
  createIdentityKeyPackage(await testEngineIdentityKeys.create());
const [current, target] = [await createPackage(), await createPackage()];
const CURRENT = current.signingFingerprint;
const TARGET = target.signingFingerprint;
const FAILURE = new Error("database closed");

const KINDS = [
  {
    kind: "switch",
    failed: "Failed to switch local identity",
    done: "Switched",
  },
  {
    kind: "import",
    failed: "Failed to import local identity",
    done: "Imported",
  },
] as const;
type Kind = (typeof KINDS)[number]["kind"];
type Refs = ReturnType<typeof renderSwitchLocalIdentityAction>["refs"];

interface Setup {
  readonly localPersistence?: null;
  /** Runs while the target is looked up or checked, before anything changes. */
  readonly onTarget?: (refs: Refs) => void;
  readonly persistSession?: () => void;
  readonly prepare?: (refs: Refs) => void;
  readonly stored?: null;
  readonly to?: string;
}

/** Leaves the current identity for the target and tells what that did. */
async function change(kind: Kind, setup: Setup = {}, engineBacked = false) {
  const errors: Array<readonly [unknown, unknown]> = [];
  const logs: string[] = [];
  const steps: string[] = [];
  const tearleads = createEngineRuntimeShell({
    blobStore: createMemoryBlobStore(),
    logger: {
      log: (message) => {
        // The SDK reports each import of a package by itself.
        if (message === "Key package imported") return;
        logs.push(message.replace("identity transition ", ""));
      },
      logError: (message, error) => errors.push([message, error]),
    },
  });
  await tearleads.identity.importKeyPackage(current);
  Reflect.set(tearleads.session, "bootstrapLocalRootContainer", async () => {
    steps.push("root folder");
  });
  const loadTarget = () => {
    steps.push("target");
    setup.onTarget?.(refs);
  };
  const repository = {
    findKeyPackage: async () => {
      loadTarget();
      return setup.stored === null ? null : target;
    },
    setActive: async () => [],
    upsert: async () => [],
  } as unknown as LocalIdentityRepository;
  const { client } = createMockEngineClient();
  const host = {
    clearDatabase: () => steps.push("clear database"),
    getEngineClient: () => (engineBacked ? client : null),
    localPersistence: setup.localPersistence === null ? null : repository,
    persistSessionBeforeIdentityTransition: async () =>
      setup.persistSession?.(),
    setTransitionInFlight: (inFlight: boolean) =>
      steps.push(inFlight ? "begin" : "end"),
    skipLegacyDatabaseBootstrap: engineBacked,
    tearleads,
  };
  const renderAction = () => {
    if (kind === "switch") {
      const { refs, switchIdentity } = renderSwitchLocalIdentityAction(host);
      return { refs, run: () => switchIdentity(setup.to ?? TARGET) };
    }
    const { importIdentity, refs } = renderImportLocalIdentityAction({
      ...host,
      identityKeys: {
        checkPackage: (keyPackage) => {
          loadTarget();
          return testEngineIdentityKeys.checkPackage(keyPackage);
        },
      },
    });
    return { refs, run: () => importIdentity(target) };
  };
  const { refs, run } = renderAction();
  setup.prepare?.(refs);
  const answer = await run();
  const active = tearleads.identity.signingFingerprint;
  return { active, answer, client, errors, logs, refs, steps };
}

const NOTHING = { active: CURRENT, errors: [], logs: [], steps: [] };
const line = (kind: Kind, event: string) =>
  `generation=1 kind=${kind} ${event}`;

for (const { done, failed, kind } of KINDS) {
  test(`${kind}: it is logged by its steps, and no other may start meanwhile`, async () => {
    const meanwhile: boolean[] = [];
    const { active, answer, errors, logs, refs, steps } = await change(kind, {
      onTarget: ({ generationInFlight, transitionInFlightRef }) => {
        meanwhile.push(
          generationInFlight.current,
          transitionInFlightRef.current,
        );
      },
    });
    expect({ active, answer, errors }).toEqual({
      active: TARGET,
      answer: true,
      errors: [],
    });
    expect(meanwhile).toEqual([true, true]);
    expect(steps).toEqual([
      "begin",
      "target",
      "clear database",
      ...(kind === "import" ? ["root folder"] : []),
      "end",
    ]);
    expect(logs).toEqual([
      ...[
        "phase=started",
        "phase=target-loaded",
        "phase=session-persisted",
        "phase=runtime-prepared",
        "phase=database-wait-started",
        "phase=database-ready",
        "result=succeeded",
      ].map((event) => line(kind, event)),
      `${done} local identity: ${TARGET}`,
    ]);
    expect(refs).toEqual({
      generationIdRef: { current: 1 },
      generationInFlight: { current: false },
      transitionInFlightRef: { current: false },
    });
  });

  test.each(["generationInFlight", "transitionInFlightRef"] as const)(
    `${kind}: it is refused while %p is set`,
    async (flag) => {
      const result = await change(kind, {
        prepare: (refs) => {
          refs[flag].current = true;
        },
      });
      expect(result).toMatchObject({ ...NOTHING, answer: false });
      expect(result.refs.generationIdRef.current).toBe(0);
      expect(result.refs[flag].current).toBe(true);
    },
  );

  test(`${kind}: without the session stored, the current identity stays`, async () => {
    const result = await change(kind, {
      persistSession: () => {
        throw FAILURE;
      },
    });
    expect(result).toMatchObject({
      active: CURRENT,
      answer: false,
      errors: [["Failed to transition local identity", FAILURE]],
      steps: ["begin", "target", "end"],
    });
    expect(result.logs.at(-1)).toBe(
      line(kind, "result=failed rollback=not-needed"),
    );
  });

  test(`${kind}: a target that can't be loaded changes nothing`, async () => {
    const result = await change(kind, {
      onTarget: () => {
        throw FAILURE;
      },
    });
    expect(result).toMatchObject({
      active: CURRENT,
      answer: false,
      errors: [[failed, FAILURE]],
      logs: [
        line(kind, "phase=started"),
        line(kind, "result=failed rollback=not-needed"),
      ],
      steps: ["begin", "target", "end"],
    });
  });

  test(`${kind}: a newer change takes over, and keeps the keys locked`, async () => {
    const result = await change(kind, {
      onTarget: ({ generationIdRef }) => {
        generationIdRef.current += 1;
      },
    });
    expect(result).toMatchObject({
      active: CURRENT,
      answer: false,
      errors: [[failed, new Error("Identity switch was superseded.")]],
      steps: ["begin", "target", "end"],
    });
    expect(result.refs.generationInFlight.current).toBe(true);
    expect(result.refs.transitionInFlightRef.current).toBe(false);
  });
}

test("a switch to the active identity has nothing to do", async () => {
  expect(await change("switch", { to: CURRENT })).toMatchObject({
    ...NOTHING,
    answer: true,
  });
});

test("a switch needs the list of stored identities, and the target in it", async () => {
  expect(await change("switch", { localPersistence: null })).toMatchObject({
    ...NOTHING,
    answer: false,
  });
  expect(await change("switch", { stored: null })).toMatchObject({
    active: CURRENT,
    answer: false,
    errors: [
      [
        "Failed to switch local identity",
        new Error("Selected local identity was not found."),
      ],
    ],
  });
});

test("an import works without a list of stored identities", async () => {
  expect(await change("import", { localPersistence: null })).toMatchObject({
    active: TARGET,
    answer: true,
  });
});

test("the engine makes an imported identity's root folder while it is current", async () => {
  const bootstrap = spyOn(
    engineWorkflows,
    "bootstrapEngineLocalRootContainer",
  ).mockResolvedValue("root");
  try {
    const { answer, client, refs, steps } = await change("import", {}, true);
    expect(answer).toBe(true);
    expect(steps).not.toContain("root folder");
    const [call] = bootstrap.mock.calls;
    expect(call?.[0]).toBe(client);
    const isCurrent = call?.[2];
    expect(isCurrent?.()).toBe(true);
    refs.generationIdRef.current += 1;
    expect(isCurrent?.()).toBe(false);
  } finally {
    bootstrap.mockRestore();
  }
});
