import {
  type SystemBootstrapEvent,
  type SystemBootstrapState,
  transitionSystemBootstrap,
} from "../../../src/providers/system-bootstrap/systemBootstrapMachine";

export const BOOTSTRAP_RUN_A = { name: "run-a" };
export const BOOTSTRAP_RUN_B = { name: "run-b" };

export const BOOTSTRAP_IDLE: Extract<SystemBootstrapState, { status: "idle" }> =
  { status: "idle" };
export const BOOTSTRAP_WAITING: Extract<
  SystemBootstrapState,
  { status: "waiting" }
> = {
  attempt: null,
  hasCompleted: false,
  status: "waiting",
};
export const BOOTSTRAP_RUNNING_A: Extract<
  SystemBootstrapState,
  { status: "running" }
> = {
  hasCompleted: false,
  run: BOOTSTRAP_RUN_A,
  status: "running",
  wakePending: false,
};
export const BOOTSTRAP_RERUNNING_A: Extract<
  SystemBootstrapState,
  { status: "running" }
> = {
  ...BOOTSTRAP_RUNNING_A,
  hasCompleted: true,
};
export const BOOTSTRAP_READY: Extract<
  SystemBootstrapState,
  { status: "ready" }
> = { status: "ready" };

export function runSystemBootstrapEvents(
  state: SystemBootstrapState,
  events: ReadonlyArray<SystemBootstrapEvent>,
): SystemBootstrapState {
  return events.reduce(transitionSystemBootstrap, state);
}
