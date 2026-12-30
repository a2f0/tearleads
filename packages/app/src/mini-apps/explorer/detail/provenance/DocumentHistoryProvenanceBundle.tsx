import { type ChangeEvent, useRef } from "react";
import {
  MiniAppButton,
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
  readonly report: VerifiedProvenanceBundleSummary;
}) {
  const { report } = params;
  const latestUpdate = report.updates[report.updates.length - 1];
  const earliestUpdate = report.updates[0];
  return (
    <dl className="explorer-document-history-provenance-report">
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
    </dl>
  );
}

/**
 * Strict-witnessed `.tlproof` v1 export and 100% offline verification controls
 * rendered beneath History verification.
 */
export function DocumentHistoryProvenanceBundle(params: {
  readonly provenance: DocumentProvenanceBundleControls;
}) {
  const { exportBundle, reset, state, verifyBundleFile } = params.provenance;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file !== undefined) {
      verifyBundleFile(file);
    }
  };

  const report =
    state.status === "exported" || state.status === "verified"
      ? state.report
      : null;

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
          aria-label={EXPLORER_LABELS.documentHistoryProvenanceVerifyAction}
          className="explorer-document-history-provenance-input"
          onChange={handleFileChange}
          ref={fileInputRef}
          type="file"
        />
        {state.status === "idle" ||
        state.status === "exporting" ||
        state.status === "verifying" ? null : (
          <MiniAppButton onClick={reset} variant="ghost">
            {EXPLORER_LABELS.documentHistoryProvenanceClearAction}
          </MiniAppButton>
        )}
      </div>
      {state.status === "exporting" ? (
        <MiniAppStatus busy>
          {EXPLORER_LABELS.documentHistoryProvenanceExporting}
        </MiniAppStatus>
      ) : null}
      {state.status === "verifying" ? (
        <MiniAppStatus busy>
          {EXPLORER_LABELS.documentHistoryProvenanceVerifying(state.fileName)}
        </MiniAppStatus>
      ) : null}
      {state.status === "error" ? (
        <MiniAppStatus role="status" tone="error">
          {state.message}
        </MiniAppStatus>
      ) : null}
      {report === null ? null : (
        <div className="explorer-document-history-provenance-summary">
          <MiniAppStatus role="status">
            {state.status === "exported"
              ? EXPLORER_LABELS.documentHistoryProvenanceExported(
                  state.fileName,
                )
              : EXPLORER_LABELS.documentHistoryProvenanceVerified(
                  state.fileName,
                )}{" "}
            {report.usedEmbeddedTrustManifest
              ? EXPLORER_LABELS.documentHistoryProvenanceEmbeddedNotice
              : EXPLORER_LABELS.documentHistoryProvenancePinnedNotice}
          </MiniAppStatus>
          <ProvenanceReportDetails report={report} />
        </div>
      )}
    </div>
  );
}
