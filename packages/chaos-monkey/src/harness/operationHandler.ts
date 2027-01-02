import type {
  ChaosOperation,
  OperationKind,
  OperationOf,
} from "./chaosOperations";
import type { ChaosState } from "./chaosState";

/** What `run` gives for an operation that turned out to mean nothing. */
export const SKIPPED = Symbol("skipped");

/** What one kind of operation needs, and what it does. */
export interface OperationHandler<Kind extends OperationKind> {
  /** Whether the operation means anything in `state`. */
  canApply(state: ChaosState, operation: OperationOf<Kind>): boolean;
  /** Runs an operation that `canApply` has let through. */
  run(state: ChaosState, operation: OperationOf<Kind>): Promise<unknown>;
}

export type OperationHandlers<Kinds extends OperationKind = OperationKind> = {
  readonly [Kind in Kinds]: OperationHandler<Kind>;
};

/** A handler looked up by the kind of the operation it is then given. */
export interface AnyOperationHandler {
  canApply(state: ChaosState, operation: ChaosOperation): boolean;
  run(state: ChaosState, operation: ChaosOperation): Promise<unknown>;
}
