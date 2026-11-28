import type {
  DocumentHistoryStop,
  DocumentHistoryVerifiedRange,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import {
  type DocumentHistoryAttributionSegments,
  resolveDocumentHistoryStopWriter,
} from "../../../../stores/document-history/documentHistoryWriter";
import { useDocumentAttributionSegments } from "../../../../stores/documents/useDocumentRowWriters";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";

function DocumentHistoryStopWriterView(params: {
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined;
  segments: DocumentHistoryAttributionSegments;
  stop: DocumentHistoryStop;
  verifiedRanges: ReadonlyArray<DocumentHistoryVerifiedRange> | null;
}) {
  const { resolveUserLabel, segments, stop, verifiedRanges } = params;
  const writer = useMemo(
    () => resolveDocumentHistoryStopWriter(verifiedRanges ?? segments, stop),
    [segments, stop, verifiedRanges],
  );
  const label =
    writer === null
      ? ""
      : getExplorerAttributionWriterLabel(writer, resolveUserLabel);
  if (writer === null || label.length === 0) {
    return null;
  }

  return (
    <span title={getExplorerAttributionWriterTitle(writer, resolveUserLabel)}>
      {`${EXPLORER_LABELS.documentHistoryUploadedBy} ${label}`}
    </span>
  );
}

function DocumentHistoryStopWriterFromDocument(params: {
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined;
  stop: DocumentHistoryStop;
  verifiedRanges: ReadonlyArray<DocumentHistoryVerifiedRange> | null;
}) {
  const segments = useDocumentAttributionSegments(true);
  return <DocumentHistoryStopWriterView {...params} segments={segments} />;
}

/**
 * Who uploaded the selected stop. Once a check has verified the history on
 * this device, its ranges say; until then the live document's edit
 * attribution does, as the server reports it. It must render under the live
 * document's provider unless `segments` are passed in from above. Nothing is
 * shown when the uploader is unknown: offline, unsynced, ambiguous, or
 * delivered by a rotation baseline.
 */
export function DocumentHistoryStopWriter(params: {
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined;
  /** Pre-read attribution segments from the live document, when held above. */
  segments?: DocumentHistoryAttributionSegments | undefined;
  stop: DocumentHistoryStop;
  /** The uploads a check verified here; null when none has. */
  verifiedRanges?: ReadonlyArray<DocumentHistoryVerifiedRange> | null;
}) {
  const verifiedRanges = params.verifiedRanges ?? null;
  if (params.segments !== undefined) {
    return (
      <DocumentHistoryStopWriterView
        resolveUserLabel={params.resolveUserLabel}
        segments={params.segments}
        stop={params.stop}
        verifiedRanges={verifiedRanges}
      />
    );
  }
  return (
    <DocumentHistoryStopWriterFromDocument
      resolveUserLabel={params.resolveUserLabel}
      stop={params.stop}
      verifiedRanges={verifiedRanges}
    />
  );
}
