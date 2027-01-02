import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Collects the steps of one run of a scenario, to check against a model. */
export interface TraceRecorder<TTrace extends { steps: readonly unknown[] }> {
  readonly record: (step: TTrace["steps"][number]) => void;
  readonly trace: () => TTrace;
}

/** `finish` makes the trace of a model from the steps recorded so far. */
export function createTraceRecorder<
  TTrace extends { steps: readonly unknown[] },
>(
  finish: (steps: Array<TTrace["steps"][number]>) => TTrace,
): TraceRecorder<TTrace> {
  const steps: Array<TTrace["steps"][number]> = [];
  return {
    record: (step) => {
      steps.push(step);
    },
    trace: () => finish([...steps]),
  };
}

/**
 * Write a trace into the directory that `directoryVariable` names, for a
 * projection check in `scripts/protocol`. A normal test run does not set the
 * variable: it records and asserts without writing anything.
 */
export function persistTrace(
  directoryVariable: string,
  trace: { readonly scenario: string },
): void {
  const directory = process.env[directoryVariable];
  if (!directory) {
    return;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${trace.scenario}.json`),
    `${JSON.stringify(trace, null, 2)}\n`,
  );
}
