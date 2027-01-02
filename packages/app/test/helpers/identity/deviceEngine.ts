import { spyOn } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import * as IdentityEngine from "../../../src/providers/engine/useIdentityEngineClient";
import { createMockEngineClient } from "../engine/mockEngineClient";
import type { RestoreList } from "../undoAfterEach";

type Workflows = typeof engineWorkflows;

/** An engine workflow as a test answers it: without the engine and the SDK. */
type Answer<Workflow> = Workflow extends (
  client: EngineClient,
  tearleads: Tearleads,
  ...request: infer Request
) => infer Outcome
  ? (...request: Request) => Outcome
  : never;

export interface DeviceAnswers {
  readonly approvePairing?: Answer<Workflows["approveEngineDevicePairing"]>;
  readonly inspectPairing?: (
    pairingToken: string,
  ) => ReturnType<Workflows["inspectEngineDevicePairing"]>;
  readonly list: Answer<Workflows["listEngineDevices"]>;
  readonly remove?: Answer<Workflows["removeEngineDevice"]>;
  readonly rename?: Answer<Workflows["renameEngineDevice"]>;
  readonly updateDescriptor?: Answer<Workflows["updateEngineDeviceDescriptor"]>;
}

const unanswered = async (): Promise<never> => {
  throw new Error("The test has no answer to this request.");
};

/** Every component finds an engine open, which answers device requests so. */
export function stubDeviceEngine(
  restores: RestoreList,
  {
    approvePairing = unanswered,
    inspectPairing = unanswered,
    list,
    remove = unanswered,
    rename = unanswered,
    updateDescriptor = unanswered,
  }: DeviceAnswers,
): void {
  restores.push(
    spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
      createMockEngineClient().client,
    ),
    spyOn(engineWorkflows, "approveEngineDevicePairing").mockImplementation(
      (_client, _sdk, ...request) => approvePairing(...request),
    ),
    spyOn(engineWorkflows, "inspectEngineDevicePairing").mockImplementation(
      (_client, pairingToken) => inspectPairing(pairingToken),
    ),
    spyOn(engineWorkflows, "listEngineDevices").mockImplementation(
      (_client, _sdk, ...request) => list(...request),
    ),
    spyOn(engineWorkflows, "removeEngineDevice").mockImplementation(
      (_client, _sdk, ...request) => remove(...request),
    ),
    spyOn(engineWorkflows, "renameEngineDevice").mockImplementation(
      (_client, _sdk, ...request) => rename(...request),
    ),
    spyOn(engineWorkflows, "updateEngineDeviceDescriptor").mockImplementation(
      (_client, _sdk, ...request) => updateDescriptor(...request),
    ),
  );
}
