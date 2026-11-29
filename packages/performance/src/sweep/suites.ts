/**
 * The eight suites of a measurement sweep with the arguments every sweep
 * uses, so one epoch's checkpoints, and one epoch and the next, measure the
 * same thing.
 */

/** In the order a sweep runs them: later suites read the canary report. */
export const sweepSuiteNames = [
  "canaries",
  "inventory",
  "plans",
  "scenarios",
  "reload",
  "realtime",
  "rotations",
  "baselines",
] as const;

export type SweepSuiteName = (typeof sweepSuiteNames)[number];

export function isSweepSuiteName(value: string): value is SweepSuiteName {
  return sweepSuiteNames.some((name) => name === value);
}

/** The `packages/bob-and-alice` scenarios every sweep profiles. */
export const coreScenarios = [
  "attachmentAccess",
  "billingPurgeRecovery",
  "concurrentFirstWriters",
  "deviceFirstCatchUp",
  "documentPurge",
  "firstMemberAdd",
  "groupShrinkCarry",
  "multiLinkDocument",
  "nestedTree",
  "realtimeHints",
  "rotationHistory",
  "stagedBaseline",
] as const;

const captureFlags = [
  "--statements",
  "--param-hash",
  "--client-statements",
  "--payload-audit",
] as const;

export interface SweepSuitePlan {
  readonly suite: SweepSuiteName;
  /** The suite's entry point, relative to `packages/performance`. */
  readonly script: string;
  readonly args: readonly string[];
  /** The scratch PostgreSQL database the suite measures against, if any. */
  readonly database?: string;
}

/** What a suite reads from the canary run of the same sweep. */
export interface SweepInputs {
  /** The canary report, for the inventory's ceiling drift. */
  readonly canariesReport?: string;
  /** Every canary's API statements in one capture, for the plan screen. */
  readonly planCapture?: string;
}

/**
 * The command for `suite`, or the input it is missing. Only the inventory
 * and the plan screen need an input; they cannot run without the canaries.
 */
export function planSweepSuite(
  suite: SweepSuiteName,
  inputs: SweepInputs,
):
  | SweepSuitePlan
  | { readonly suite: SweepSuiteName; readonly missing: string } {
  const script = `src/${suite}/index.ts`;
  switch (suite) {
    case "canaries":
      return { suite, script, args: [...captureFlags] };
    case "inventory":
      if (inputs.canariesReport === undefined)
        return { suite, missing: "a canary report" };
      return { suite, script, args: ["--canaries", inputs.canariesReport] };
    case "plans":
      if (inputs.planCapture === undefined)
        return { suite, missing: "the canaries' statement captures" };
      return {
        suite,
        script,
        args: ["--capture", inputs.planCapture, "--limit", "25"],
        database: "tearleads_plans_probe",
      };
    case "scenarios":
      return {
        suite,
        script,
        args: [
          ...coreScenarios.flatMap((name) => ["--scenario", name]),
          ...captureFlags,
        ],
      };
    case "reload":
      return {
        suite,
        script,
        args: ["--documents", "10,100", "--samples", "2", "--peer-edits", "3"],
        database: "tearleads_reload_probe",
      };
    case "realtime":
      return {
        suite,
        script,
        args: ["--sizes", "100", "--samples", "3"],
        database: "tearleads_realtime_probe",
      };
    case "rotations":
      return {
        suite,
        script,
        args: ["--rotations", "1,4", "--depth", "3", "--samples", "1"],
        database: "tearleads_rotations_probe",
      };
    case "baselines":
      return {
        suite,
        script,
        args: ["--sizes-mb", "1,5", "--chunk-mb", "6", "--samples", "1"],
        database: "tearleads_baselines_probe",
      };
  }
}
