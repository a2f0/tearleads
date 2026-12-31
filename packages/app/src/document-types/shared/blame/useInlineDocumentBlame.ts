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
import { UsersIcon } from "../../../components/icons/themedIcons";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { DocumentHistoryViewContext } from "../../../stores/document-history/historicalDocumentView";
import {
  DocumentContext,
  DocumentEngineSliceContext,
  DocumentIsHistoricalContext,
  DocumentLocalIdContext,
} from "../../../stores/documents/DocumentsProvider";
import { useDocumentRowPlace } from "../DocumentRowPlace";
import { useDocumentFindSuppressed } from "../find/DocumentFindScope";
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

interface KeyedBlameDisplayNames {
  readonly names: ReadonlyMap<string, string>;
  readonly organizationId: string | null;
}

const EMPTY_KEYED_NAMES: KeyedBlameDisplayNames = {
  names: EMPTY_DISPLAY_NAMES,
  organizationId: null,
};

function findContainerOrganizationId(
  containerIds: ReadonlyArray<string>,
  nodes: ReadonlyArray<{
    readonly id: string;
    readonly organizationId: string | null;
  }>,
): string | null {
  for (const cid of containerIds) {
    const match = nodes.find((node) => node.id === cid);
    if (match?.organizationId) return match.organizationId;
  }
  return null;
}

function useDocumentOrganizationId(input: {
  readonly containerIdsKey: string;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly fallbackOrganizationId: string | null;
  readonly isOpen: boolean;
}): string | null {
  const { containerIdsKey, engineClient, fallbackOrganizationId, isOpen } =
    input;
  const [listedOrg, setListedOrg] = useState<{
    readonly containerIdsKey: string;
    readonly organizationId: string | null;
  }>({ containerIdsKey: "", organizationId: null });
  const [containerRevision, setContainerRevision] = useState(0);

  useEffect(() => {
    if (!isOpen || !engineClient || containerIdsKey.length === 0) return;
    return engineClient.subscribe("explorer", () =>
      setContainerRevision((rev) => rev + 1),
    );
  }, [containerIdsKey, engineClient, isOpen]);

  useEffect(() => {
    if (!isOpen || !engineClient || containerIdsKey.length === 0) return;
    const ids = containerIdsKey.split("\0");
    let cancelled = false;
    void engineClient
      .dispatch({ method: "listContainers" })
      .then((res) => {
        if (cancelled) return;
        const orgId =
          res.kind === "containers"
            ? findContainerOrganizationId(ids, res.containers)
            : null;
        setListedOrg({ containerIdsKey, organizationId: orgId });
      })
      .catch(() => {
        if (!cancelled) setListedOrg({ containerIdsKey, organizationId: null });
      });
    return () => {
      cancelled = true;
    };
  }, [containerIdsKey, containerRevision, engineClient, isOpen]);

  // Only unfiled documents fall back to the active org; a document with linked
  // container IDs whose container is not yet listed resolves to null (compact
  // IDs) rather than risking lookup against the wrong organization.
  if (containerIdsKey.length === 0) return fallbackOrganizationId;
  return listedOrg.containerIdsKey === containerIdsKey
    ? listedOrg.organizationId
    : null;
}

function useResolveBlameDisplayNames(input: {
  readonly containerIdsKey: string;
  readonly currentAuthorId: string | null;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly fallbackOrganizationId: string | null;
  readonly isOpen: boolean;
  readonly state: InlineBlameState;
}): ReadonlyMap<string, string> {
  const {
    containerIdsKey,
    currentAuthorId,
    engineClient,
    fallbackOrganizationId,
    isOpen,
    state,
  } = input;
  const organizationId = useDocumentOrganizationId({
    containerIdsKey,
    engineClient,
    fallbackOrganizationId,
    isOpen,
  });
  const [stored, setStored] =
    useState<KeyedBlameDisplayNames>(EMPTY_KEYED_NAMES);
  const [rosterRevision, setRosterRevision] = useState(0);
  const userIdsKey = useMemo(
    () => collectBlameWriterUserIds(state).join("\0"),
    [state],
  );

  useEffect(() => {
    if (!engineClient || !isOpen) return;
    const bump = () => setRosterRevision((rev) => rev + 1);
    const unsubContacts = engineClient.subscribe("contacts", bump);
    const unsubOrg = engineClient.subscribe("org-manager", bump);
    return () => {
      unsubContacts();
      unsubOrg();
    };
  }, [engineClient, isOpen]);

  useEffect(() => {
    if (!engineClient || !organizationId || userIdsKey.length === 0) {
      setStored(EMPTY_KEYED_NAMES);
      return;
    }
    const userIds = userIdsKey.split("\0");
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
        setStored({
          names: map.size > 0 ? map : EMPTY_DISPLAY_NAMES,
          organizationId,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setStored({ names: EMPTY_DISPLAY_NAMES, organizationId });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    currentAuthorId,
    engineClient,
    organizationId,
    rosterRevision,
    userIdsKey,
  ]);

  return organizationId !== null && stored.organizationId === organizationId
    ? stored.names
    : EMPTY_DISPLAY_NAMES;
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

function useBlameTitleBarAction(input: {
  readonly enabled: boolean;
  readonly id: string;
  readonly isOpen: boolean;
  readonly toggle: () => void;
}) {
  const { enabled, id, isOpen, toggle } = input;
  const action = useMemo(
    () =>
      enabled
        ? {
            icon: createElement(UsersIcon, { "aria-hidden": true, size: 18 }),
            id,
            label: isOpen ? "Hide Blame" : "Show Blame",
            onClick: toggle,
            priority: 75,
          }
        : null,
    [enabled, id, isOpen, toggle],
  );
  useWindowTitleBarAction(action);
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

  useBlameTitleBarAction({
    enabled:
      enabled &&
      !isRowShown &&
      !isSuppressed &&
      Boolean(localId) &&
      engineClient !== null,
    id,
    isOpen,
    toggle,
  });

  const runtime = useOptionalTearleadsRuntime();
  const displayNames = useResolveBlameDisplayNames({
    containerIdsKey:
      engineSlice?.status === "ready"
        ? engineSlice.state.containerIds.join("\0")
        : "",
    currentAuthorId,
    engineClient,
    fallbackOrganizationId: runtime?.auth.organizationId ?? null,
    isOpen,
    state,
  });

  return { close, currentAuthorId, displayNames, isOpen, state, toggle };
}
