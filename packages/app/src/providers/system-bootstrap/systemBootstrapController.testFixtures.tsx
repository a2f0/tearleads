import {
  type ContainerContentsStore,
  createDomainScope,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import type {
  SystemBootstrapRunInput,
  SystemBootstrapRunOutcome,
} from "./systemBootstrapRun";
import { useSystemBootstrapController } from "./useSystemBootstrapController";

export function bootstrapInput(targetKey: string): SystemBootstrapRunInput {
  const state: RuntimeSnapshot["state"] = {
    containerId: "root",
    domainScope: createDomainScope(),
    events: [],
    online: true,
  };
  return {
    appData: {
      auth: {
        authToken: null,
        isAuthenticated: true,
        organizationId: "org",
        userId: "user",
      },
      crypto: {
        encapsulationKeyPair: null,
        signingFingerprint: "fingerprint",
        signingKeyPair: null,
      },
      // The controller reads ownership, not these opaque runtime operations.
      infra: { dbId: "db", dbStatus: "ready" } as RuntimeSnapshot["infra"],
      state,
      util: {} as RuntimeSnapshot["util"],
    },
    bootstrapContacts: false,
    containerContentsStore: {} as ContainerContentsStore,
    systemContainers: [],
    targetKey,
    tearleads: {} as Tearleads,
  };
}

type PendingRun = ReturnType<
  typeof Promise.withResolvers<SystemBootstrapRunOutcome>
> & {
  readonly input: SystemBootstrapRunInput;
};

export function controlledRuns() {
  const runs: PendingRun[] = [];
  let closing = false;
  const runBootstrap = (input: SystemBootstrapRunInput) => {
    const run = Promise.withResolvers<SystemBootstrapRunOutcome>();
    runs.push({ input, ...run });
    if (closing) run.resolve("complete");
    return run.promise;
  };
  return {
    runBootstrap,
    runs,
    async close() {
      closing = true;
      await act(async () => {
        for (const run of runs) run.resolve("complete");
        await Promise.allSettled(runs.map((run) => run.promise));
      });
    },
  };
}

interface Props {
  readonly accountReachable?: boolean;
  readonly bootstrapInput: SystemBootstrapRunInput | null;
  readonly enabled: boolean;
}

export function renderController(
  runBootstrap: (
    input: SystemBootstrapRunInput,
  ) => Promise<SystemBootstrapRunOutcome>,
  initialProps: Props,
  options: {
    readonly accountPauseMs?: (unansweredRuns: number) => number;
    readonly strict?: boolean;
    readonly errors?: unknown[];
  } = {},
) {
  const logError = (message: string | Error, cause?: unknown) => {
    options.errors?.push({ message, cause });
  };
  return renderHook(
    (props: Props) =>
      useSystemBootstrapController({
        ...props,
        accountPauseMs: options.accountPauseMs,
        logError,
        runBootstrap,
      }),
    { initialProps, ...(options.strict ? { wrapper: StrictMode } : {}) },
  );
}
