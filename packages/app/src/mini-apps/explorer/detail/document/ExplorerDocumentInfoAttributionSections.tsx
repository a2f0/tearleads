import type {
  DocumentAttributionRangesPage,
  DocumentInfo,
} from "@tearleads/client-sdk";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  MiniAppButton,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import type { ExplorerDocumentAttributionRangesLoader } from "../../../../stores/explorer/documentInfo";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { EXPLORER_LABELS } from "../../labels";
import {
  editRangesTransition,
  getEditRangeItems,
  getLoadedEditRanges,
  INITIAL_EDIT_RANGES_STATE,
  needsEditRanges,
} from "../../model/editRangesMachine";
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
} from "./ExplorerDocumentInfoGeneralSections";

const EDIT_RANGES_PAGE_SIZE = 100;

async function requestEditRangesPage(input: {
  cursor: string | null;
  documentId: string;
  expectedRevision: number | null;
  load: ExplorerDocumentAttributionRangesLoader;
}): Promise<DocumentAttributionRangesPage> {
  const page = await input.load({
    cursor: input.cursor,
    documentId: input.documentId,
    ...(input.expectedRevision === null
      ? {}
      : { expectedRevision: input.expectedRevision }),
    limit: EDIT_RANGES_PAGE_SIZE,
  });
  if (page.documentId !== input.documentId) {
    throw new Error(EXPLORER_LABELS.documentInfoEditRangesDocumentChanged);
  }
  if (
    input.expectedRevision !== null &&
    page.attributionRevision !== input.expectedRevision
  ) {
    throw new Error(EXPLORER_LABELS.documentInfoEditRangesRevisionChanged);
  }
  return page;
}

function useEditRangesState(input: {
  attributionScopeKey: string | null;
  compactAttributionRevision: number | null;
  documentId: string | null;
  load: ExplorerDocumentAttributionRangesLoader;
  /** The range the route names, which needs the list it is read from. */
  openRowKey: string | null;
}) {
  const { compactAttributionRevision, openRowKey } = input;
  const [expanded, setExpanded] = useState(false);
  const [state, dispatch] = useReducer(
    editRangesTransition,
    INITIAL_EDIT_RANGES_STATE,
  );
  const lastRequestIdRef = useRef(0);

  useLayoutEffect(() => {
    setExpanded(false);
    dispatch({ type: "reset" });
  }, [
    input.attributionScopeKey,
    input.compactAttributionRevision,
    input.documentId,
  ]);

  const loadPage = useCallback(
    async (cursor: string | null, expectedRevision: number | null) => {
      if (!input.documentId) {
        return;
      }
      lastRequestIdRef.current += 1;
      const requestId = lastRequestIdRef.current;
      dispatch({ cursor, requestId, type: "request" });

      try {
        const page = await requestEditRangesPage({
          cursor,
          documentId: input.documentId,
          expectedRevision,
          load: input.load,
        });
        dispatch({ page, requestId, type: "succeed" });
      } catch (error) {
        dispatch({
          error: unknownErrorMessage(error),
          requestId,
          type: "fail",
        });
      }
    },
    [input.documentId, input.load],
  );

  const isUnloaded = needsEditRanges(state);
  const expand = useCallback(() => {
    setExpanded(true);
    if (isUnloaded) {
      void loadPage(null, compactAttributionRevision);
    }
  }, [compactAttributionRevision, isUnloaded, loadPage]);
  useEffect(() => {
    if (openRowKey !== null && !expanded) {
      expand();
    }
  }, [expand, expanded, openRowKey]);

  return {
    collapse: () => setExpanded(false),
    expand,
    expanded,
    loadPage,
    state,
  };
}

/** The document's edit ranges, and the one the route names, if any. */
function useEditRanges(params: AttributionSectionsProps) {
  const { attributionUserLabelResolver, documentInfo } = params;
  const { closeInfoRow, place } = useExplorerInfoNavigation();
  const remoteInfo = documentInfo?.remoteInfo;
  const documentId = documentInfo?.local.documentId ?? null;
  const compactAttributionRevision = remoteInfo?.attributionRevision ?? null;
  const isAvailable =
    params.showDocumentEditRanges &&
    !!remoteInfo &&
    remoteInfo.attributionStatus !== "unavailable" &&
    (remoteInfo.attributionStatus !== "available" ||
      remoteInfo.attributionSegments.length > 0) &&
    compactAttributionRevision !== null &&
    documentId !== null;
  const { collapse, expand, expanded, loadPage, state } = useEditRangesState({
    attributionScopeKey: remoteInfo?.currentManifestHash ?? null,
    compactAttributionRevision,
    documentId,
    load: params.loadDocumentAttributionRanges,
    openRowKey: isAvailable ? place.rowKey : null,
  });
  const loaded = getLoadedEditRanges(state);
  const items = getEditRangeItems(state);
  const { getRowDetailOpeners, openRow, openRowStatus } =
    useExplorerInfoRowDetail({
      allRowsLoaded:
        isAvailable &&
        state.status === "loaded" &&
        state.loaded.nextCursor === null,
      getDetail: (item) =>
        getEditRangeDetail(item, attributionUserLabelResolver),
      getKey: getEditRangeKey,
      rows: items,
    });

  return {
    documentId,
    expanded,
    getRowDetailOpeners,
    isAvailable,
    /** The first page is on its way, and with it perhaps the range named. */
    isLoadingOpenRow:
      isAvailable &&
      place.rowKey !== null &&
      loaded === null &&
      state.status !== "failed",
    items,
    loadMore: () => {
      if (loaded?.nextCursor) {
        void loadPage(loaded.nextCursor, loaded.attributionRevision);
      }
    },
    openRow: isAvailable ? openRow : null,
    openRowStatus,
    // A failed cursor or expected revision is not recoverable by replaying the
    // same request. Restart from the current server scope and let that first
    // page pin the revision used by subsequent pages.
    retry: () => void loadPage(null, null),
    state,
    toggleExpanded: () => {
      if (!expanded) {
        expand();
        return;
      }
      collapse();
      if (place.rowKey !== null) {
        closeInfoRow();
      }
    },
  };
}

type EditRangesModel = ReturnType<typeof useEditRanges>;

function ExpandedEditRanges(params: {
  attributionUserLabelResolver:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  model: EditRangesModel;
}) {
  const { items, loadMore, retry, state } = params.model;
  return (
    <>
      {state.status === "failed" ? null : params.model.openRowStatus}
      {items.length > 0 ? (
        <EditRangesTable
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          getRowDetailOpeners={params.model.getRowDetailOpeners}
          items={items}
        />
      ) : null}
      {state.status === "loading" ? (
        <MiniAppStatus>
          {EXPLORER_LABELS.documentInfoEditRangesLoading}
        </MiniAppStatus>
      ) : null}
      {state.status === "failed" ? (
        <>
          <MiniAppStatus tone="error">{state.error}</MiniAppStatus>
          <MiniAppButton
            className="explorer-info-inline-action"
            onClick={retry}
          >
            {EXPLORER_LABELS.retry}
          </MiniAppButton>
        </>
      ) : null}
      {state.status === "loaded" && items.length === 0 ? (
        <MiniAppStatus>
          {EXPLORER_LABELS.documentInfoEditRangesEmpty}
        </MiniAppStatus>
      ) : null}
      {state.status === "loaded" && state.loaded.nextCursor ? (
        <MiniAppButton
          className="explorer-info-inline-action"
          onClick={loadMore}
        >
          {EXPLORER_LABELS.documentInfoEditRangesLoadMore}
        </MiniAppButton>
      ) : null}
    </>
  );
}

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
      {model.expanded ? <ExpandedEditRanges {...params} /> : null}
    </MiniAppInfoSection>
  );
}

interface AttributionSectionsProps {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  documentInfo: DocumentInfo | null;
  loadDocumentAttributionRanges: ExplorerDocumentAttributionRangesLoader;
  requestAttributionProfileHydration?:
    | ExplorerAttributionProfileHydrationRequester
    | undefined;
  showDocumentEditRanges: boolean;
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
  const { documentId, items } = model;
  useEffect(() => {
    const contributorUserIds = [
      ...new Set(items.map((item) => item.writerUserId)),
    ];
    if (documentId && contributorUserIds.length > 0) {
      requestAttributionProfileHydration?.({ contributorUserIds, documentId });
    }
  }, [documentId, items, requestAttributionProfileHydration]);

  if (model.openRow) {
    return model.openRow;
  }
  if (model.isLoadingOpenRow) {
    return (
      <MiniAppStatus>
        {EXPLORER_LABELS.documentInfoEditRangesLoading}
      </MiniAppStatus>
    );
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
    </>
  );
}
