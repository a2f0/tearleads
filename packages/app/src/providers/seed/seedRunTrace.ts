/**
 * Production-safe trace lines for browser dataset seeding.
 *
 * Every line is assembled here from a CLOSED vocabulary — run counters,
 * millisecond durations, integer counts, and enumerated kinds/phases/reasons
 * that appear as literal alternatives in the pattern below. No filenames,
 * document titles, folder names, user IDs, key material, or free-form error
 * text can enter a line, and the System Monitor validates each line against
 * `SEED_RUN_TRACE_FRAGMENT` before copying a report.
 */

import {
  type ExpectedSeedFailure,
  isSeedAbortError,
} from "@tearleads/app-domain/providers/seed/seedSession";
import type { SeedActionKind } from "./seedRunnerMachine";

export const SEED_RUN_PHASES = [
  "started",
  "assets-loaded",
  "account-ready",
  "peer-admitted",
  "roster-done",
  "folder-grants-done",
  "root-documents-done",
  "folders-done",
  "collaborator-done",
  "remote-fixtures-done",
  "local-fixtures-done",
  "refreshing",
] as const;

export type SeedRunPhase = (typeof SEED_RUN_PHASES)[number];

export const SEED_EXPECTED_FAILURE_REASONS = [
  "verified-purge",
  "recovered-stale-target",
  "refused-stale-bind",
] as const;

export type SeedExpectedFailureTraceReason =
  (typeof SEED_EXPECTED_FAILURE_REASONS)[number];

const EXPECTED_FAILURE_TO_TRACE_REASON: Readonly<
  Record<ExpectedSeedFailure, SeedExpectedFailureTraceReason>
> = {
  "recovered stale target": "recovered-stale-target",
  "refused stale bind": "refused-stale-bind",
  "verified purge": "verified-purge",
};

export const SEED_FAILURE_REASONS = [
  "aborted",
  "account-unready",
  "api-failure",
  "assets-fetch",
  "assets-manifest",
  "attachment-changed",
  "attachment-upload",
  "attachment-verify",
  "folder-create",
  "identity-changed",
  "member-edit",
  "other",
  "peer-share",
  "roster",
  "scope-changed",
  "seed-account",
  "sync-timeout",
  "wrong-org",
] as const;

export type SeedFailureReason = (typeof SEED_FAILURE_REASONS)[number];

/** Fixed thrown message prefixes mapped to enumerated clipboard-safe reasons. */
const FAILURE_PREFIXES: ReadonlyArray<readonly [string, SeedFailureReason]> = [
  ["Could not load Continuity asset ", "assets-fetch"],
  ["Invalid Continuity manifest", "assets-manifest"],
  ["Continuity manifest mismatch:", "assets-manifest"],
  ["Invalid Continuity seed", "assets-manifest"],
  ["Invalid seed ", "assets-manifest"],
  ["Could not upload seed attachment:", "attachment-upload"],
  ["Empty seed attachment:", "attachment-upload"],
  ["Missing fixture attachment", "attachment-upload"],
  ["The attachment changed during upload:", "attachment-changed"],
  ["Could not verify seed attachment bindings.", "attachment-verify"],
  ["The bound attachment could not be verified locally:", "attachment-verify"],
  ["The bound bytes differ from the edited attachment:", "attachment-verify"],
  ["The API did not answer completely,", "api-failure"],
  ["Could not read organization memberships from the API.", "api-failure"],
  ["Could not load folders from the API.", "api-failure"],
  ["Timed out waiting for ", "sync-timeout"],
  ["Could not finish syncing ", "sync-timeout"],
  ["Could not sync the seed document.", "sync-timeout"],
  ["Could not create the ", "folder-create"],
  ["Could not move Trashed Refusal Folder to Trash.", "folder-create"],
  ["Failed to create the Contacts system container.", "folder-create"],
  ["Could not share seeded folder with peer.", "peer-share"],
  [
    "Could not share the read-only refusal folder with the signed-in account.",
    "peer-share",
  ],
  ["The API did not register a seed account.", "seed-account"],
  ["The API refused to sign in a seed account.", "seed-account"],
  ["Could not revoke a seed account's session", "seed-account"],
  ["The API did not return a seed account's organization.", "seed-account"],
  ["Could not add ", "roster"],
  ["Could not share the folder with ", "roster"],
  ["Could not read the organization's groups.", "roster"],
  ["The group ", "roster"],
  ["Roster seeding requires a signed-in organization.", "roster"],
  [
    "Could not load the personal organization directory to share folders with peer.",
    "peer-share",
  ],
  ["The active signing identity changed during seeding.", "identity-changed"],
  ["The Continuity writer scope changed.", "scope-changed"],
  ["Switch back to your personal organization", "wrong-org"],
  ["You are not a member of organization ", "wrong-org"],
  ["Seeding requires a signed-in account.", "account-unready"],
  ["Local identity is not ready for seeding.", "account-unready"],
  ["Could not resolve the ", "account-unready"],
  ["Container contents store did not become ready.", "account-unready"],
];

const KIND_FRAGMENT = "continuity|disaster-recovery|sync-refusals";
const PHASE_FRAGMENT = SEED_RUN_PHASES.join("|");
const EXPECTED_FAILURE_FRAGMENT = SEED_EXPECTED_FAILURE_REASONS.join("|");
const FAILURE_REASON_FRAGMENT = SEED_FAILURE_REASONS.join("|");

/**
 * Unanchored alternatives for composition into the System Monitor report
 * allowlist. Use `SEED_RUN_TRACE_PATTERN` to validate a complete line.
 */
export const SEED_RUN_TRACE_FRAGMENT = [
  `seed run=\\d+ kind=(?:${KIND_FRAGMENT}) phase=(?:${PHASE_FRAGMENT})`,
  `seed run=\\d+ kind=(?:${KIND_FRAGMENT}) expected-failure reason=(?:${EXPECTED_FAILURE_FRAGMENT})`,
  `seed run=\\d+ kind=continuity summary synced=\\d+ purged=\\d+ folders=\\d+ shared=\\d+ left=\\d+ members=\\d+ additions=\\d+`,
  `seed run=\\d+ kind=sync-refusals summary remote=(?:true|false) collaborator=(?:true|false) fixtures=\\d+`,
  `seed run=\\d+ kind=disaster-recovery summary documents=\\d+ incidents=\\d+`,
  `seed run=\\d+ kind=(?:${KIND_FRAGMENT}) result=(?:completed|cancelled) durationMs=\\d+`,
  `seed run=\\d+ kind=(?:${KIND_FRAGMENT}) result=failed reason=(?:${FAILURE_REASON_FRAGMENT}) durationMs=\\d+`,
]
  .map((alternative) => `(?:${alternative})`)
  .join("|");

/** Anchored validator: a string is a seed trace line in full, or not at all. */
export const SEED_RUN_TRACE_PATTERN = new RegExp(
  `^(?:${SEED_RUN_TRACE_FRAGMENT})$`,
  "u",
);

export type SeedRunSummary =
  | {
      /** Lines and file additions roster members made in this run. */
      readonly additions: number;
      readonly folders: number;
      readonly kind: "continuity";
      readonly left: number;
      /** Roster members; 0 when the run seeded no roster. */
      readonly members: number;
      readonly purged: number;
      readonly shared: number;
      readonly synced: number;
    }
  | {
      readonly collaborator: boolean;
      readonly fixtures: number;
      readonly kind: "sync-refusals";
      readonly remote: boolean;
    }
  | {
      readonly documents: number;
      readonly incidents: number;
      readonly kind: "disaster-recovery";
    };

export type SeedRunResultTrace =
  | { readonly durationMs: number; readonly status: "completed" | "cancelled" }
  | {
      readonly durationMs: number;
      readonly reason: SeedFailureReason;
      readonly status: "failed";
    };

export interface SeedRunTraceEmitter {
  readonly expectedFailure: (reason: ExpectedSeedFailure) => void;
  readonly phase: (phase: SeedRunPhase) => void;
  readonly result: (result: SeedRunResultTrace) => void;
  readonly summary: (summary: SeedRunSummary) => void;
}

function safeNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function classifySeedFailureReason(error: unknown): SeedFailureReason {
  if (isSeedAbortError(error)) return "aborted";
  const message = error instanceof Error ? error.message : "";
  for (const [prefix, reason] of FAILURE_PREFIXES) {
    if (message.startsWith(prefix)) return reason;
  }
  if (
    message.includes("requires the signed-in account's personal organization.")
  ) {
    return "wrong-org";
  }
  // A member's failed addition names the member first.
  if (
    message.includes(" could not open ") ||
    message.includes(" could not add to ")
  ) {
    return "member-edit";
  }
  return "other";
}

export function createSeedRunTraceEmitter(input: {
  readonly emit: (line: string) => void;
  readonly kind: SeedActionKind;
  readonly runId: number;
}): SeedRunTraceEmitter {
  const prefix = `seed run=${safeNonNegativeInt(input.runId)} kind=${input.kind}`;
  return {
    expectedFailure(reason) {
      input.emit(
        `${prefix} expected-failure reason=${EXPECTED_FAILURE_TO_TRACE_REASON[reason]}`,
      );
    },
    phase(phase) {
      input.emit(`${prefix} phase=${phase}`);
    },
    result(outcome) {
      const durationMs = safeNonNegativeInt(outcome.durationMs);
      if (outcome.status === "failed") {
        input.emit(
          `${prefix} result=failed reason=${outcome.reason} durationMs=${durationMs}`,
        );
        return;
      }
      input.emit(`${prefix} result=${outcome.status} durationMs=${durationMs}`);
    },
    summary(summary) {
      const run = safeNonNegativeInt(input.runId);
      if (summary.kind === "disaster-recovery") {
        input.emit(
          `seed run=${run} kind=disaster-recovery summary documents=${safeNonNegativeInt(summary.documents)} incidents=${safeNonNegativeInt(summary.incidents)}`,
        );
        return;
      }
      if (summary.kind === "continuity") {
        input.emit(
          `seed run=${run} kind=continuity summary synced=${safeNonNegativeInt(summary.synced)} purged=${safeNonNegativeInt(summary.purged)} folders=${safeNonNegativeInt(summary.folders)} shared=${safeNonNegativeInt(summary.shared)} left=${safeNonNegativeInt(summary.left)} members=${safeNonNegativeInt(summary.members)} additions=${safeNonNegativeInt(summary.additions)}`,
        );
        return;
      }
      input.emit(
        `seed run=${run} kind=sync-refusals summary remote=${summary.remote} collaborator=${summary.collaborator} fixtures=${safeNonNegativeInt(summary.fixtures)}`,
      );
    },
  };
}
