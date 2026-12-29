/**
 * The scheduled jobs the API runs, one per Cron trigger in `wrangler.jsonc`.
 * A job runs its steps in order; each step is independent, so one that fails
 * never skips the rest. The Worker's `scheduled` handler finds the job by its
 * cron, and the root console lists the jobs, steps, and schedules from here.
 * Schedules are fixed in code for now: changing one means changing both this
 * catalog and the trigger (a test keeps the two in step).
 */
export interface ScheduledJobStep {
  /** The step's key in a run's record; stable across releases. */
  readonly name: string;
  readonly label: string;
  readonly description: string;
}

export interface ScheduledJob {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Five-field UTC cron expression, exactly as `wrangler.jsonc` registers it. */
  readonly cron: string;
  readonly steps: readonly ScheduledJobStep[];
}

/**
 * Workers end a Cron invocation within 15 minutes, so a run still recorded as
 * running this long after it started never finished.
 */
export const JOB_RUN_ABANDONED_AFTER_MS = 20 * 60_000;

/** How long past a firing a run may take to appear before the job is late. */
export const JOB_LATE_GRACE_MS = 5 * 60_000;

/** How long runs are kept: successes briefly, anything else for a month. */
export const JOB_RUN_RETENTION_DAYS = { succeeded: 7, other: 30 } as const;

export const SCHEDULED_JOBS = [
  {
    id: "billing-maintenance",
    name: "Billing maintenance",
    description:
      "Ends free trials that have run out, purges organizations past their purge date, and pushes seat counts to Stripe. One probe reads every step's candidates, so a pass with nothing to do reads once; recording the run adds one insert and one update.",
    cron: "* * * * *",
    steps: [
      {
        name: "trialExpiry",
        label: "Trial expiry",
        description:
          "Moves organizations whose free trial has ended out of the trial.",
      },
      {
        name: "organizationPurge",
        label: "Organization purge",
        description:
          "Deletes the data of disabled organizations whose purge date has passed.",
      },
      {
        name: "stripeSeatSync",
        label: "Stripe seat sync",
        description:
          "Brings each Stripe subscription's seat quantity in line with its organization.",
      },
    ],
  },
  {
    id: "storage-maintenance",
    name: "Storage maintenance",
    description:
      "Reclaims storage nothing references any more and prunes old job runs.",
    cron: "0 * * * *",
    steps: [
      {
        name: "blobGarbageCollection",
        label: "Blob garbage collection",
        description:
          "Deletes blobs no longer referenced once their grace period passes, and expired upload stages.",
      },
      {
        name: "expiredCarriedRekeyStages",
        label: "Expired carried-rekey stages",
        description:
          "Deletes uncommitted carried descendant rekey stages whose expiration timestamp has passed.",
      },
      {
        name: "jobRunRetention",
        label: "Job run retention",
        description: `Deletes successful job runs after ${JOB_RUN_RETENTION_DAYS.succeeded} days and every other run after ${JOB_RUN_RETENTION_DAYS.other}.`,
      },
    ],
  },
  {
    id: "transparency-witnessing",
    name: "Transparency witnessing",
    description:
      "Drains queued transparency leaves, signs committed log frontiers outside the sequencer lock, and refreshes C2SP witness cosignatures.",
    cron: "*/2 * * * *",
    steps: [
      {
        name: "sequenceAndSign",
        label: "Sequence and sign",
        description:
          "Drains pending transparency leaves in pending_seq order and recovers or signs any unsigned committed frontier.",
      },
      {
        name: "witnessCheckpoints",
        label: "Witness checkpoints",
        description:
          "Submits signed transparency checkpoints to configured C2SP witnesses, verifies quorum cosignatures, and refreshes quiet logs.",
      },
    ],
  },
] as const satisfies readonly ScheduledJob[];

type CatalogJob = (typeof SCHEDULED_JOBS)[number];
export type ScheduledJobId = CatalogJob["id"];

export function findScheduledJob(id: string): CatalogJob | undefined {
  return SCHEDULED_JOBS.find((job) => job.id === id);
}

export function scheduledJobForCron(cron: string): CatalogJob | undefined {
  return SCHEDULED_JOBS.find((job) => job.cron === cron);
}
