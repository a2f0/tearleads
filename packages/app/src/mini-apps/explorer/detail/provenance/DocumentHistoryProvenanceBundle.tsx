import { type ChangeEvent, useRef } from "react";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import type { VerifiedProvenanceBundleSummary } from "../../../../stores/document-history/documentProvenanceBundle";
import type { DocumentProvenanceBundleControls } from "../../../../stores/document-history/useDocumentProvenanceBundle";
import { formatMiniAppDateTimeSeconds } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";

function formatUpperBound(unixSeconds: number): string {
  return formatMiniAppDateTimeSeconds(unixSeconds * 1000, {
    emptyFallback: `${unixSeconds}s`,
  });
}

function ProvenanceReportDetails(params: {
  readonly openDocumentId: string | null;
  readonly report: VerifiedProvenanceBundleSummary;
}) {
  const { openDocumentId, report } = params;
  const latestUpdate = report.updates[report.updates.length - 1];
  const earliestUpdate = report.updates[0];
  const hasDocumentMismatch =
    openDocumentId !== null &&
    openDocumentId.length > 0 &&
    report.documentId !== openDocumentId;
  return (
    <>
      {hasDocumentMismatch ? (
        <MiniAppNoticeBanner
          description={EXPLORER_LABELS.documentHistoryProvenanceDocumentMismatchDescription(
            report.documentId,
            openDocumentId,
          )}
          title={EXPLORER_LABELS.documentHistoryProvenanceDocumentMismatchTitle}
          tone="warning"
        />
      ) : null}
      <dl className="explorer-document-history-provenance-report">
        <div>
          <dt>{EXPLORER_LABELS.documentHistoryProvenanceDocumentLabel}</dt>
          <dd>{`${report.documentId} (org ${report.organizationId})`}</dd>
        </div>
        <div>
          <dt>{EXPLORER_LABELS.documentHistoryProvenanceContributorsLabel}</dt>
          <dd>
            {report.contributors.length === 0
              ? "0"
              : report.contributors
                  .map(
                    (c) =>
                      `${c.writerUserId} (${c.writerKeyFingerprint.slice(0, 12)}, ${c.opCount} ops)`,
                  )
                  .join(", ")}
          </dd>
        </div>
        <div>
          <dt>{EXPLORER_LABELS.documentHistoryProvenanceLogsLabel}</dt>
          <dd>
            {report.logs
              .map(
                (l) =>
                  `${l.logId} (tree ${l.witnessedTreeSize}, quorum ${l.verifiedWitnessIds.length}/${l.requiredWitnesses})`,
              )
              .join(", ")}
          </dd>
        </div>
        {earliestUpdate === undefined || latestUpdate === undefined ? null : (
          <div>
            <dt>{EXPLORER_LABELS.documentHistoryProvenanceUpdatesLabel}</dt>
            <dd>
              {`<= ${formatUpperBound(earliestUpdate.witnessedUpperBoundUnixSeconds)}`}
              {report.updates.length > 1
                ? ` .. <= ${formatUpperBound(latestUpdate.witnessedUpperBoundUnixSeconds)}`
                : ""}
              {` (${EXPLORER_LABELS.documentHistoryProvenanceSummary(
                report.updates.length,
                report.verifiedLeafCount,
                report.replayedPeerCount,
              )})`}
            </dd>
          </div>
        )}
        <div>
          <dt>{EXPLORER_LABELS.documentHistoryProvenanceScopeLabel}</dt>
          <dd>
            {EXPLORER_LABELS.documentHistoryProvenanceWriterAclNotice}
            {latestUpdate === undefined
              ? ""
              : ` ${EXPLORER_LABELS.documentHistoryProvenancePrefixNote(
                  latestUpdate.sequence,
                )}`}
          </dd>
        </div>
      </dl>
    </>
  );
}

function ProvenanceStatusPanel(params: {
  readonly openDocumentId: string | null;
  readonly state: DocumentProvenanceBundleControls["state"];
}) {
  const { openDocumentId, state } = params;
  switch (state.status) {
    case "idle":
      return (
        <MiniAppStatus>
          {EXPLORER_LABELS.documentHistoryProvenanceExportSensitivityNotice}
        </MiniAppStatus>
      );
    case "exporting":
      return (
        <MiniAppStatus busy>
          {EXPLORER_LABELS.documentHistoryProvenanceExporting}
        </MiniAppStatus>
      );
    case "verifying":
      return (
        <MiniAppStatus busy>
          {EXPLORER_LABELS.documentHistoryProvenanceVerifying(state.fileName)}
        </MiniAppStatus>
      );
    case "error":
      return (
        <MiniAppStatus role="status" tone="error">
          {state.message}
        </MiniAppStatus>
      );
    case "verified_unpinned":
      return (
        <div className="explorer-document-history-provenance-summary">
          <MiniAppNoticeBanner
            description={
              EXPLORER_LABELS.documentHistoryProvenanceEmbeddedNotice
            }
            title={EXPLORER_LABELS.documentHistoryProvenanceVerifiedUnpinned(
              state.fileName,
            )}
            tone="warning"
          />
          <ProvenanceReportDetails
            openDocumentId={openDocumentId}
            report={state.report}
          />
        </div>
      );
    case "exported":
    case "verified":
      return (
        <div className="explorer-document-history-provenance-summary">
          <MiniAppStatus role="status">
            {state.status === "exported"
              ? EXPLORER_LABELS.documentHistoryProvenanceExported(
                  state.fileName,
                )
              : EXPLORER_LABELS.documentHistoryProvenanceVerified(
                  state.fileName,
                )}{" "}
            {EXPLORER_LABELS.documentHistoryProvenancePinnedNotice}
            {state.status === "exported"
              ? ` ${EXPLORER_LABELS.documentHistoryProvenanceExportSensitivityNotice}`
              : ""}
          </MiniAppStatus>
          <ProvenanceReportDetails
            openDocumentId={openDocumentId}
            report={state.report}
          />
        </div>
      );
  }
}

/**
 * Strict-witnessed `.tlproof` v1 export and 100% offline verification controls
 * rendered beneath History verification.
 */
export function DocumentHistoryProvenanceBundle(params: {
  readonly provenance: DocumentProvenanceBundleControls;
}) {
  const { exportBundle, openDocumentId, reset, state, verifyBundleFile } =
    params.provenance;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canDismiss =
    state.status !== "idle" &&
    state.status !== "exporting" &&
    state.status !== "verifying";

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file !== undefined) {
      verifyBundleFile(file);
    }
  };

  return (
    <div className="explorer-document-history-provenance">
      <div className="explorer-document-history-provenance-actions">
        <MiniAppButton
          loading={state.status === "exporting"}
          onClick={exportBundle}
        >
          {EXPLORER_LABELS.documentHistoryProvenanceExportAction}
        </MiniAppButton>
        <MiniAppButton
          loading={state.status === "verifying"}
          onClick={() => fileInputRef.current?.click()}
        >
          {EXPLORER_LABELS.documentHistoryProvenanceVerifyAction}
        </MiniAppButton>
        <input
          accept=".tlproof,.json,application/json"
          aria-hidden="true"
          className="explorer-document-history-provenance-input"
          onChange={handleFileChange}
          ref={fileInputRef}
          tabIndex={-1}
          type="file"
        />
        {canDismiss ? (
          <MiniAppButton onClick={reset} variant="ghost">
            {EXPLORER_LABELS.documentHistoryProvenanceClearAction}
          </MiniAppButton>
        ) : null}
      </div>
      <ProvenanceStatusPanel
        openDocumentId={openDocumentId ?? null}
        state={state}
      />
    </div>
  );
}
