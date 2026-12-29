import type { DocumentInfo } from "@tearleads/client-sdk";
import { useEffect, useLayoutEffect, useState } from "react";
import {
  MiniAppButton,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { useExplorerInfoNavigation } from "../row-detail/ExplorerInfoNavigation";
import {
  ExplorerInfoUnlistedRow,
  useExplorerInfoRowDetail,
} from "../row-detail/ExplorerInfoRowDetail";
import {
  EditRangesTable,
  getEditRangeDetail,
  getEditRangeKey,
} from "./ExplorerDocumentInfoEditRangesTable";
import {
  ExplorerDocumentInfoBlameSection,
  ExplorerDocumentInfoCharacterBlameSection,
  ExplorerDocumentInfoContributorsSection,
  ExplorerDocumentInfoFieldBlameSection,
  ExplorerDocumentInfoRowBlameSection,
} from "./ExplorerDocumentInfoGeneralSections";

interface AttributionSectionsProps {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  documentInfo: DocumentInfo | null;
  requestAttributionProfileHydration?:
    | ExplorerAttributionProfileHydrationRequester
    | undefined;
  showDocumentEditRanges: boolean;
}

/** The document's SQLite-backed edit ranges, and the one the route names, if any. */
function useEditRanges(params: AttributionSectionsProps) {
  const { attributionUserLabelResolver, documentInfo } = params;
  const { closeInfoRow, place } = useExplorerInfoNavigation();
  const spans = documentInfo?.attribution?.spans ?? [];
  const documentScopeId =
    documentInfo?.local.documentId ?? documentInfo?.local.localId ?? null;
  const isAvailable = params.showDocumentEditRanges && spans.length > 0;
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    setExpanded(false);
  }, [documentScopeId]);

  useEffect(() => {
    if (isAvailable && place.rowKey !== null && !expanded) {
      setExpanded(true);
    }
  }, [expanded, isAvailable, place.rowKey]);

  const { getRowDetailOpeners, openRow, openRowStatus } =
    useExplorerInfoRowDetail({
      allRowsLoaded: isAvailable,
      getDetail: (item) =>
        getEditRangeDetail(item, attributionUserLabelResolver),
      getKey: getEditRangeKey,
      rows: spans,
    });

  return {
    documentScopeId,
    expanded,
    getRowDetailOpeners,
    isAvailable,
    items: spans,
    openRow: isAvailable ? openRow : null,
    openRowStatus,
    toggleExpanded: () => {
      if (!expanded) {
        setExpanded(true);
        return;
      }
      setExpanded(false);
      if (place.rowKey !== null) {
        closeInfoRow();
      }
    },
  };
}

type EditRangesModel = ReturnType<typeof useEditRanges>;

function ExplorerDocumentInfoEditRangesSection(params: {
  attributionUserLabelResolver:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  model: EditRangesModel;
}) {
  const { model } = params;
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.documentInfoEditRangesHeading}>
      <MiniAppButton
        aria-expanded={model.expanded}
        className="explorer-info-inline-action"
        onClick={model.toggleExpanded}
      >
        {model.expanded
          ? EXPLORER_LABELS.documentInfoEditRangesHide
          : EXPLORER_LABELS.documentInfoEditRangesShow}
      </MiniAppButton>
      {model.expanded ? (
        <>
          {model.openRowStatus}
          {model.items.length > 0 ? (
            <EditRangesTable
              attributionUserLabelResolver={params.attributionUserLabelResolver}
              getRowDetailOpeners={model.getRowDetailOpeners}
              items={model.items}
            />
          ) : (
            <MiniAppStatus>
              {EXPLORER_LABELS.documentInfoEditRangesEmpty}
            </MiniAppStatus>
          )}
        </>
      ) : null}
    </MiniAppInfoSection>
  );
}

/** Who wrote what: the Attribution tab, or the one edit range open from it. */
export function ExplorerDocumentInfoAttributionSections(
  params: AttributionSectionsProps,
) {
  const {
    attributionUserLabelResolver,
    documentInfo,
    requestAttributionProfileHydration,
  } = params;
  const model = useEditRanges(params);
  const { documentScopeId, items } = model;
  useEffect(() => {
    const contributorUserIds = [
      ...new Set(items.map((item) => item.writerUserId)),
    ];
    if (documentScopeId && contributorUserIds.length > 0) {
      requestAttributionProfileHydration?.({
        contributorUserIds,
        documentId: documentScopeId,
      });
    }
  }, [documentScopeId, items, requestAttributionProfileHydration]);

  if (model.openRow) {
    return model.openRow;
  }

  return (
    <>
      <ExplorerDocumentInfoContributorsSection
        attributionUserLabelResolver={attributionUserLabelResolver}
        documentInfo={documentInfo}
      />
      {model.isAvailable ? (
        <ExplorerDocumentInfoEditRangesSection
          attributionUserLabelResolver={attributionUserLabelResolver}
          model={model}
        />
      ) : documentInfo ? (
        <ExplorerInfoUnlistedRow />
      ) : null}
      <ExplorerDocumentInfoCharacterBlameSection
        attributionUserLabelResolver={attributionUserLabelResolver}
        documentInfo={documentInfo}
      />
      <ExplorerDocumentInfoBlameSection
        attributionUserLabelResolver={attributionUserLabelResolver}
        documentInfo={documentInfo}
      />
      <ExplorerDocumentInfoFieldBlameSection
        attributionUserLabelResolver={attributionUserLabelResolver}
        documentInfo={documentInfo}
      />
      <ExplorerDocumentInfoRowBlameSection
        attributionUserLabelResolver={attributionUserLabelResolver}
        documentInfo={documentInfo}
      />
    </>
  );
}
