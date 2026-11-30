/**
 * The nine suites of a measurement sweep with the arguments every sweep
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
  "hydration",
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

/** The scratch PostgreSQL database each probe measures against. */
export const sweepSuiteDatabases: Partial<Record<SweepSuiteName, string>> = {
  plans: "tearleads_plans_probe",
  reload: "tearleads_reload_probe",
  realtime: "tearleads_realtime_probe",
  rotations: "tearleads_rotations_probe",
  baselines: "tearleads_baselines_probe",
  hydration: "tearleads_hydration_probe",
};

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

function withDatabase(plan: SweepSuitePlan): SweepSuitePlan {
  const database = sweepSuiteDatabases[plan.suite];
  return database === undefined ? plan : { ...plan, database };
}

/** What a suite reads from the canary run of the same sweep. */
export interface SweepInputs {
  /** The canary report, for the inventory's ceiling drift. */
  readonly canariesReport?: string;
  /** Every canary's API statements in one capture, for the plan screen. */
  readonly planCapture?: string;
}

interface MissingSweepInput {
  readonly suite: SweepSuiteName;
  readonly missing: string;
}

/**
 * The command for `suite`, or the input it is missing. Only the inventory
 * and the plan screen need an input; they cannot run without the canaries.
 */
export function planSweepSuite(
  suite: SweepSuiteName,
  inputs: SweepInputs,
): SweepSuitePlan | MissingSweepInput {
  const plan = suiteCommand(suite, inputs);
  return "missing" in plan ? plan : withDatabase(plan);
}

function suiteCommand(
  suite: SweepSuiteName,
  inputs: SweepInputs,
): SweepSuitePlan | MissingSweepInput {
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
      };
    case "realtime":
      return {
        suite,
        script,
        args: ["--sizes", "100", "--samples", "3"],
      };
    case "rotations":
      return {
        suite,
        script,
        args: ["--rotations", "1,4", "--depth", "3", "--samples", "1"],
      };
    case "baselines":
      return {
        suite,
        script,
        args: ["--sizes-mb", "1,5", "--chunk-mb", "6", "--samples", "1"],
      };
    case "hydration":
      return {
        suite,
        script,
        args: ["--folders", "54", "--samples", "2", "--latency-ms", "300"],
      };
  }
}
