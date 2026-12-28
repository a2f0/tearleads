import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { wrapDirectEngineHostAsAsync } from "../../engine/directEngineTransport";
import type { DirectEngineHost } from "../../engine/engineClientTypes";
import { dispatchAsyncRustEngineCommand } from "./coLocatedRustAsyncDispatch";
import { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

const ACTIVE = {
  authenticated: true,
  effects: [],
  lifecycle: "active",
} as unknown as EngineWasmSyncStatus;

const EDITS = [
  {
    method: "renameContainer",
    params: { containerId: "folder-1", name: "Costs" },
  },
  {
    method: "setContainerIcon",
    params: { containerId: "folder-1", icon: "lucide:star" },
  },
  {
    method: "setContainerPrimaryDocument",
    params: { containerId: "folder-1", documentId: "doc-1" },
  },
] as const;

type Edit = (typeof EDITS)[number];

/** An engine that refuses each edit, and counts how often sync is stepped. */
function refusingEngine(options: { readonly failsToStep?: boolean } = {}) {
  const reported: string[] = [];
  const statuses: EngineWasmSyncStatus[] = [];
  const runner = new CoLocatedRustSyncEffectRunner(
    { runSerializedSyncCallback: () => Promise.resolve() },
    {
      onSyncError: (error) => reported.push(error.message),
      onSyncStatus: (status) => statuses.push(status),
    },
  );
  runner.applyStatus(ACTIVE);
  statuses.length = 0;
  const refuse = (): never => {
    throw new Error("the stored name does not open");
  };
  const syncStep = () => {
    if (options.failsToStep) throw new Error("the step failed");
    return ACTIVE;
  };
  return { refuse, reported, runner, statuses, syncStep };
}

type Dispatch = (
  fixture: ReturnType<typeof refusingEngine>,
  edit: Edit,
) => Promise<unknown>;

const dispatchers: ReadonlyArray<readonly [string, Dispatch]> = [
  [
    "direct host",
    ({ refuse, runner, syncStep }, edit) =>
      dispatchAsyncRustEngineCommand(
        wrapDirectEngineHostAsAsync({
          [edit.method]: refuse,
          syncStep,
        } as unknown as DirectEngineHost),
        edit,
        runner,
      ),
  ],
  [
    "async host",
    ({ refuse, runner, syncStep }, edit) =>
      dispatchAsyncRustEngineCommand(
        {
          [edit.method]: async () => refuse(),
          syncStep: async () => syncStep(),
        } as unknown as AsyncEngineHost,
        edit,
        runner,
      ),
  ],
];

describe.each(dispatchers)(
  "a refused folder edit through the %s dispatcher",
  (_name, dispatch) => {
    test.each(EDITS)("steps sync after $method", async (edit) => {
      const fixture = refusingEngine();
      await expect(dispatch(fixture, edit)).rejects.toThrow("does not open");
      expect(fixture.statuses).toEqual([ACTIVE]);
    });

    test.each(EDITS)(
      "keeps the error of $method if the step fails",
      async (edit) => {
        const fixture = refusingEngine({ failsToStep: true });
        await expect(dispatch(fixture, edit)).rejects.toThrow("does not open");
        expect(fixture.reported).toEqual(["the step failed"]);
      },
    );
  },
);
