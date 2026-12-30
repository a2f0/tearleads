import { resolveEngineDisplayIdentities } from "@tearleads/client-sdk/engine-workflows";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import {
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { UsersIcon } from "../../components/icons/themedIcons";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { DocumentHistoryViewContext } from "../../stores/document-history/historicalDocumentView";
import {
  DocumentContext,
  DocumentEngineSliceContext,
  DocumentIsHistoricalContext,
  DocumentLocalIdContext,
} from "../../stores/documents/DocumentsProvider";
import { useDocumentRowPlace } from "./DocumentRowPlace";
import { useDocumentFindSuppressed } from "./find/DocumentFindScope";
import {
  INITIAL_INLINE_BLAME_STATE,
  type InlineBlameEvent,
  type InlineBlameState,
  transitionInlineBlameState,
} from "./inlineBlameMachine";

export interface InlineDocumentBlameController {
  readonly close: () => void;
  readonly currentAuthorId: string | null;
  readonly displayNames: ReadonlyMap<string, string>;
  readonly isOpen: boolean;
  readonly state: InlineBlameState;
  readonly toggle: () => void;
}

const EMPTY_DISPLAY_NAMES: ReadonlyMap<string, string> = new Map();

function collectBlameWriterUserIds(state: InlineBlameState): string[] {
  const report =
    state.status === "ready" || state.status === "loading"
      ? state.report
      : null;
  if (!report) return [];
  const ids = new Set<string>();
  for (const c of report.contributors) {
    if (c.writerUserId) ids.add(c.writerUserId);
  }
  for (const f of report.fieldBlame) {
    if (f.writerUserId) ids.add(f.writerUserId);
  }
  for (const w of report.textBlame?.writers ?? []) {
    if (w.writerUserId) ids.add(w.writerUserId);
  }
  return [...ids];
}

function useResolveBlameDisplayNames(input: {
  readonly currentAuthorId: string | null;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly organizationId: string | null;
  readonly state: InlineBlameState;
}): ReadonlyMap<string, string> {
  const { currentAuthorId, engineClient, organizationId, state } = input;
  const [names, setNames] =
    useState<ReadonlyMap<string, string>>(EMPTY_DISPLAY_NAMES);
  const userIds = useMemo(() => collectBlameWriterUserIds(state), [state]);
  const userIdsKey = userIds.join("\0");

  useEffect(() => {
    if (!engineClient || !organizationId || userIds.length === 0) {
      setNames(EMPTY_DISPLAY_NAMES);
      return;
    }
    let cancelled = false;
    void resolveEngineDisplayIdentities(engineClient, {
      organizationId,
      requesterUserId: currentAuthorId,
      userIds,
    })
      .then((resolved) => {
        if (cancelled) return;
        const map = new Map<string, string>();
        for (const user of resolved.users) {
          if (user.displayName) map.set(user.userId, user.displayName);
        }
        setNames(map.size > 0 ? map : EMPTY_DISPLAY_NAMES);
      })
      .catch(() => {
        if (!cancelled) setNames(EMPTY_DISPLAY_NAMES);
      });
    return () => {
      cancelled = true;
    };
  }, [currentAuthorId, engineClient, organizationId, userIds, userIdsKey]);

  return names;
}

function useFetchInlineBlame(
  engineClient: ReturnType<typeof useIdentityEngineClient>,
  localId: string | null,
  state: InlineBlameState,
  dispatch: (event: InlineBlameEvent) => void,
) {
  useEffect(() => {
    if (state.status !== "loading" || !localId || !engineClient) return;
    const { requestId } = state;
    let cancelled = false;
    void engineClient
      .dispatch({ method: "inspectDocumentBlame", params: { localId } })
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "documentBlame") {
          dispatch({ report: res.result.blame, requestId, type: "loaded" });
          return;
        }
        dispatch({
          message: "Blame is unavailable for this document.",
          requestId,
          type: "failed",
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        dispatch({
          message:
            error instanceof Error && error.message.length > 0
              ? error.message
              : "Failed to load blame.",
          requestId,
          type: "failed",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [dispatch, engineClient, localId, state]);
}

/**
 * Registers an inline Blame toggle in the pane title bar (`Show Blame` /
 * `Hide Blame`) and loads counter-exact Rust blame via `inspectDocumentBlame`
 * when active. Automatically refreshes if the document version advances while
 * open, and resets when switching documents.
 */
export function useInlineDocumentBlame(params: {
  readonly enabled: boolean;
  readonly id: string;
}): InlineDocumentBlameController {
  const { enabled, id } = params;
  const activeDocument = useContext(DocumentContext);
  const localId = useContext(DocumentLocalIdContext);
  const engineSlice = useContext(DocumentEngineSliceContext);
  const isHistorical = useContext(DocumentIsHistoricalContext);
  const historyView = useContext(DocumentHistoryViewContext);
  const suppressed = useDocumentFindSuppressed();
  const isSuppressed = isHistorical || historyView !== null || suppressed;
  const engineClient = useIdentityEngineClient();
  const { isRowShown } = useDocumentRowPlace();
  const [state, dispatch] = useReducer(
    transitionInlineBlameState,
    INITIAL_INLINE_BLAME_STATE,
  );

  const versionVector =
    engineSlice?.status === "ready"
      ? (engineSlice.state.document?.versionVector ?? null)
      : null;
  const currentAuthorId =
    typeof activeDocument?.getSnapshot === "function"
      ? activeDocument.getSnapshot().currentAuthorId
      : null;

  const trackedDocRef = useRef<{
    readonly doc: typeof activeDocument;
    readonly localId: string | null;
    readonly version: string | null;
  }>({ doc: activeDocument, localId, version: versionVector });

  useEffect(() => {
    const prev = trackedDocRef.current;
    trackedDocRef.current = {
      doc: activeDocument,
      localId,
      version: versionVector,
    };
    if (!Object.is(prev.doc, activeDocument) || prev.localId !== localId) {
      dispatch({ type: "document-changed" });
    } else if (prev.version !== versionVector) {
      dispatch({ type: "version-changed" });
    }
  }, [activeDocument, localId, versionVector]);

  useEffect(() => {
    if (isSuppressed) {
      dispatch({ type: "closed" });
    }
  }, [isSuppressed]);

  useFetchInlineBlame(
    engineClient,
    isSuppressed ? null : localId,
    state,
    dispatch,
  );

  const isOpen = !isSuppressed && state.status !== "off";
  const toggle = useCallback(() => dispatch({ type: "toggled" }), []);
  const close = useCallback(() => dispatch({ type: "closed" }), []);

  const canShowAction =
    enabled &&
    !isRowShown &&
    !isSuppressed &&
    Boolean(localId) &&
    engineClient !== null;
  const action = useMemo(
    () =>
      canShowAction
        ? {
            icon: createElement(UsersIcon, { "aria-hidden": true, size: 18 }),
            id,
            label: isOpen ? "Hide Blame" : "Show Blame",
            onClick: toggle,
            priority: 75,
          }
        : null,
    [canShowAction, id, isOpen, toggle],
  );
  useWindowTitleBarAction(action);

  const runtime = useOptionalTearleadsRuntime();
  const organizationId = runtime?.auth.organizationId ?? null;
  const displayNames = useResolveBlameDisplayNames({
    currentAuthorId,
    engineClient,
    organizationId,
    state,
  });

  return { close, currentAuthorId, displayNames, isOpen, state, toggle };
}
