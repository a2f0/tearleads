import { expect, test } from "bun:test";
import { createSeedAbortError } from "@tearleads/app-domain/providers/seed/seedSession";
import {
  classifySeedFailureReason,
  createSeedRunTraceEmitter,
  SEED_FAILURE_REASONS,
  SEED_RUN_PHASES,
  SEED_RUN_TRACE_PATTERN,
} from "./seedRunTrace";

test("every emitted seed trace line matches the clipboard-safe pattern", () => {
  const lines: string[] = [];
  const continuity = createSeedRunTraceEmitter({
    emit: (line) => lines.push(line),
    kind: "continuity",
    runId: 1,
  });
  const refusals = createSeedRunTraceEmitter({
    emit: (line) => lines.push(line),
    kind: "sync-refusals",
    runId: 2,
  });

  for (const phase of SEED_RUN_PHASES) {
    continuity.phase(phase);
  }
  continuity.expectedFailure("verified purge");
  continuity.expectedFailure("recovered stale target");
  continuity.expectedFailure("refused stale bind");
  continuity.summary({
    additions: 14,
    folders: 4,
    kind: "continuity",
    left: 1,
    members: 4,
    purged: 2,
    shared: 3,
    synced: 24,
  });
  continuity.result({ durationMs: 1234, status: "completed" });
  continuity.result({ durationMs: 42, status: "cancelled" });
  for (const reason of SEED_FAILURE_REASONS) {
    continuity.result({ durationMs: 99, reason, status: "failed" });
  }
  refusals.summary({
    collaborator: false,
    fixtures: 16,
    kind: "sync-refusals",
    remote: false,
  });
  refusals.summary({
    collaborator: true,
    fixtures: 16,
    kind: "sync-refusals",
    remote: true,
  });
  refusals.result({ durationMs: 120, status: "completed" });
  const disasterRecovery = createSeedRunTraceEmitter({
    emit: (line) => lines.push(line),
    kind: "disaster-recovery",
    runId: 3,
  });
  disasterRecovery.phase("remote-fixtures-done");
  disasterRecovery.summary({
    documents: 4,
    incidents: 5,
    kind: "disaster-recovery",
  });
  disasterRecovery.result({ durationMs: 80, status: "completed" });

  for (const line of lines) {
    expect(line).toMatch(SEED_RUN_TRACE_PATTERN);
  }
});

test("classifySeedFailureReason maps known messages without leaking filenames or free text", () => {
  expect(classifySeedFailureReason(createSeedAbortError())).toBe("aborted");
  expect(
    classifySeedFailureReason(
      new Error(
        "Could not upload seed attachment: household-refrigerator.jpg. Run seed again to resume.",
      ),
    ),
  ).toBe("attachment-upload");
  expect(
    classifySeedFailureReason(
      new Error(
        "The attachment changed during upload: household-refrigerator.jpg. Run seed again to resume.",
      ),
    ),
  ).toBe("attachment-changed");
  expect(
    classifySeedFailureReason(
      new Error(
        "The API did not answer completely, so the result may be partial: POST /blobs/{blobId}/attachment-bindings failed 1 time(s)",
      ),
    ),
  ).toBe("api-failure");
  expect(
    classifySeedFailureReason(
      new Error("Seed requires the signed-in account's personal organization."),
    ),
  ).toBe("wrong-org");
  expect(
    classifySeedFailureReason(
      new Error("Could not add Rosa Reyes to the roster."),
    ),
  ).toBe("roster");
  expect(
    classifySeedFailureReason(
      new Error("rosa-reyes could not open family-plan."),
    ),
  ).toBe("member-edit");
  expect(
    classifySeedFailureReason(
      new Error("The API did not register a seed account."),
    ),
  ).toBe("seed-account");
  expect(
    classifySeedFailureReason(
      new Error("PRIVATE customer note exploded unexpectedly"),
    ),
  ).toBe("other");
  expect(classifySeedFailureReason("not-an-error")).toBe("other");
});

test("seed trace pattern is anchored and rejects untrusted tokens", () => {
  const rejected = [
    "seed run=1 kind=continuity phase=started file=household-refrigerator.jpg",
    "PRIVATE seed run=1 kind=continuity phase=started",
    "seed run=1 kind=continuity phase=household-refrigerator",
    "seed run=1 kind=continuity result=failed reason=household-refrigerator durationMs=10",
    "seed run=1 kind=continuity expected-failure reason=other",
    "seed run=1 kind=other phase=started",
    "seed run=1 kind=sync-refusals summary synced=1 purged=0 folders=0 shared=0 left=0",
    "seed run=1 kind=continuity summary synced=1 purged=0 folders=0 shared=0 left=0 members=rosa additions=0",
    "seed run=1 kind=sync-refusals summary remote=true fixtures=16",
    "seed run=1 kind=disaster-recovery summary documents=4",
    "seed run=1 kind=disaster-recovery summary documents=4 incidents=5 folder=Disaster",
  ];

  for (const line of rejected) {
    expect(line).not.toMatch(SEED_RUN_TRACE_PATTERN);
  }
});
