import { isDocumentBaselineStageErrorCode } from "@tearleads/validators/response";
import type {
  DocumentBaselineStageApi,
  DocumentBaselineStageFailure,
} from "../../../data/documents/shared/sync/baselineStageApi";
import { DocumentRotationBaselineStageError } from "./rotationBaselineErrors";
import { stagedBaselineRefusalEvent } from "./stagedBaselineMachine";
import {
  dropStagedBaselineUpload,
  type StagedBaselineUpload,
  type StagedBaselineUploads,
} from "./stagedBaselineUploads";

export interface StagedBaselineRefusalRun {
  readonly attempt: number;
  readonly context: {
    readonly api: DocumentBaselineStageApi;
    readonly uploads: StagedBaselineUploads;
  };
  readonly upload: StagedBaselineUpload;
}

/** Refusals that ask the caller to come back: a timeout, and a throttle. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 429]);

/**
 * Whether a failed stage request says nothing about the upload: it got no
 * answer, the API failed, or the API asked the writer to come back later.
 * The stage is then left for the next run. Any other refusal without a
 * stage code is one a retry would meet again: access and billing (`403`,
 * `402`), a request the API will not take (`400`, `413`), and the
 * document's own refusal, an uncoded `409`, which a stage route sends when
 * the document is gone or takes no write as it stands.
 */
function saysNothing(failure: DocumentBaselineStageFailure): boolean {
  const { status } = failure;
  return status === null || status >= 500 || TRANSIENT_STATUSES.has(status);
}

/**
 * Whether `run` is still the document's live upload and its current run:
 * neither another attempt of this upload nor a replacement upload for a
 * different key has taken the document over.
 */
export function isCurrentStagedBaselineRun(
  run: StagedBaselineRefusalRun,
): boolean {
  return (
    run.context.uploads.get(run.upload.documentId) === run.upload &&
    run.upload.state.attempt === run.attempt
  );
}

/**
 * A refused stage request. Its coded refusal moves the machine. Any other
 * failure — or a coded refusal that does not apply in the upload's current
 * state (`unexpected_refusal`) — ends the run: one the API gave on purpose
 * gives the upload up, and a stage the writer gives up is deleted, so it does
 * not hold one of the user's open stages until it expires.
 */
export async function refuseStagedBaselineRequest(
  run: StagedBaselineRefusalRun,
  failure: DocumentBaselineStageFailure,
): Promise<void> {
  // The answer is to a run a later one took over: it is nobody's failure,
  // and the upload it would give up is the later run's.
  if (!isCurrentStagedBaselineRun(run)) return;
  if (!isDocumentBaselineStageErrorCode(failure.code)) {
    if (!saysNothing(failure)) {
      run.upload.dispatch({ attempt: run.attempt, type: "released" });
      await dropStagedBaselineUpload(run.context, run.upload);
    }
    throw new DocumentRotationBaselineStageError(
      failure.message,
      failure.code,
      failure.status,
    );
  }
  const next = run.upload.dispatch(
    stagedBaselineRefusalEvent(failure.code, run.attempt),
  );
  if (next.status === "failed" && next.reason === "unexpected_refusal") {
    await dropStagedBaselineUpload(run.context, run.upload);
    throw new DocumentRotationBaselineStageError(
      failure.message,
      failure.code,
      failure.status,
    );
  }
}
