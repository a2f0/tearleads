import {
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
  type DomainScope,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
} from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { listEngineAllDocuments } from "../../providers/engine/engineDocumentQueries";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import { subscribeToDocumentSummaryDirectory } from "./documentSummarySubscriptions";
import {
  type ScopedDocumentSummaries,
  useScopedDocumentSummaries,
} from "./useScopedDocumentSummaries";

type DocumentSummarySort = (
  left: DocumentSummary,
  right: DocumentSummary,
) => number;

interface UseDocumentSummariesInput {
  documentKind?: StoredDocumentKind | undefined;
  loadErrorMessage: string;
  sortSummaries?: DocumentSummarySort | undefined;
  subscriptionContainerId?: string | null | undefined;
}

function documentSummaryMatchesKind(
  documentSummary: DocumentSummary,
  documentKind: StoredDocumentKind | undefined,
): boolean {
  return (
    documentKind === undefined ||
    (documentSummary.documentKind ?? DEFAULT_DOCUMENT_KIND) === documentKind
  );
}

function orderDocumentSummaries(
  documentSummaries: ReadonlyArray<DocumentSummary>,
  sortSummaries: DocumentSummarySort | undefined,
): DocumentSummary[] {
  const nextDocumentSummaries = Array.from(documentSummaries);
  return sortSummaries
    ? nextDocumentSummaries.sort(sortSummaries)
    : nextDocumentSummaries;
}

type FieldComparators<T> = {
  readonly [K in keyof T]-?: (left: T, right: T) => boolean;
};

const DOCUMENT_SUMMARY_COMPARATORS = Object.values({
  accessStateHash: (left, right) =>
    left.accessStateHash === right.accessStateHash,
  avatar: (left, right) =>
    left.avatar?.storageKey === right.avatar?.storageKey &&
    left.avatar?.mimeType === right.avatar?.mimeType &&
    left.avatar?.byteLength === right.avatar?.byteLength,
  containerId: (left, right) => left.containerId === right.containerId,
  createdAt: (left, right) => left.createdAt === right.createdAt,
  documentId: (left, right) => left.documentId === right.documentId,
  documentKind: (left, right) => left.documentKind === right.documentKind,
  effectiveAccessLevel: (left, right) =>
    left.effectiveAccessLevel === right.effectiveAccessLevel,
  icon: (left, right) => left.icon === right.icon,
  id: (left, right) => left.id === right.id,
  title: (left, right) => left.title === right.title,
  updatedAt: (left, right) => left.updatedAt === right.updatedAt,
} satisfies FieldComparators<DocumentSummary>);

function areDocumentSummariesEqual(
  left: DocumentSummary,
  right: DocumentSummary,
): boolean {
  return DOCUMENT_SUMMARY_COMPARATORS.every((compare) => compare(left, right));
}

export function mergeDocumentSummary(
  currentDocumentSummaries: ReadonlyArray<DocumentSummary>,
  nextDocumentSummary: DocumentSummary,
  documentKind: StoredDocumentKind | undefined,
): ReadonlyArray<DocumentSummary> {
  if (!documentSummaryMatchesKind(nextDocumentSummary, documentKind)) {
    if (
      !currentDocumentSummaries.some(
        (summary) => summary.id === nextDocumentSummary.id,
      )
    ) {
      return currentDocumentSummaries;
    }
    return currentDocumentSummaries.filter(
      (summary) => summary.id !== nextDocumentSummary.id,
    );
  }

  const existingDocumentIndex = currentDocumentSummaries.findIndex(
    (documentSummary) => documentSummary.id === nextDocumentSummary.id,
  );
  if (existingDocumentIndex < 0) {
    return [...currentDocumentSummaries, nextDocumentSummary];
  }
  const existingDocument = currentDocumentSummaries[existingDocumentIndex];
  if (
    existingDocument !== undefined &&
    areDocumentSummariesEqual(existingDocument, nextDocumentSummary)
  ) {
    return currentDocumentSummaries;
  }
  return currentDocumentSummaries.map((documentSummary, index) =>
    index === existingDocumentIndex ? nextDocumentSummary : documentSummary,
  );
}

function useDocumentSummaryMutations(input: {
  documentKind: StoredDocumentKind | undefined;
  domainScope: DomainScope;
  setSummaryState: Dispatch<SetStateAction<ScopedDocumentSummaries>>;
}) {
  const { documentKind, domainScope, setSummaryState } = input;

  const mergeSummary = useCallback(
    (nextDocumentSummary: DocumentSummary) => {
      setSummaryState((current) => {
        const sameScope = current.domainScope === domainScope;
        const baseSummaries = sameScope ? current.summaries : [];
        const nextSummaries = mergeDocumentSummary(
          baseSummaries,
          nextDocumentSummary,
          documentKind,
        );
        if (sameScope && nextSummaries === current.summaries) {
          return current;
        }
        return {
          domainScope,
          ready: sameScope && current.ready,
          summaries: nextSummaries,
        };
      });
    },
    [documentKind, domainScope, setSummaryState],
  );

  return { mergeSummary };
}

function usePersistedDocumentSummaries({
  documentKind,
  domainScope,
  loadErrorMessage,
  mergeSummary,
  setSummaryState,
  subscriptionContainerId,
}: {
  documentKind: StoredDocumentKind | undefined;
  domainScope: DomainScope;
  loadErrorMessage: string;
  mergeSummary: (summary: DocumentSummary) => void;
  subscriptionContainerId: string | null;
  setSummaryState: Dispatch<SetStateAction<ScopedDocumentSummaries>>;
}) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const explorerSlice = useOptionalEngineSlice("explorer");
  const explorerSliceRevision = explorerSlice?.revision ?? 0;
  const { view } = useDeviceFirstContainerContents();
  useEffect(() => {
    void explorerSliceRevision;
    if (appData.infra.dbStatus !== "ready") {
      setSummaryState({ domainScope, summaries: [], ready: false });
      return;
    }

    return subscribeToDocumentSummaryDirectory({
      isCurrent: () =>
        tearleads.runtime.input().state.domainScope === domainScope,
      load: async () =>
        engineClient
          ? listEngineAllDocuments(
              engineClient,
              documentKind === undefined ? undefined : { documentKind },
            )
          : ((
              await tearleads.documents.list(
                documentKind === undefined ? {} : { documentKind },
              )
            )?.rows ?? []),
      onLoaded: (summaries) =>
        setSummaryState({ domainScope, summaries, ready: true }),
      onPersisted: mergeSummary,
      onError: (error) => {
        appData.util.logError(loadErrorMessage, error);
        setSummaryState((current) => ({
          domainScope,
          summaries:
            current.domainScope === domainScope ? current.summaries : [],
          ready: true,
        }));
      },
      subscribePersisted: (listener) =>
        tearleads.documents.subscribe(listener, {
          containerId: subscriptionContainerId,
        }),
      view,
    });
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    documentKind,
    domainScope,
    engineClient,
    explorerSliceRevision,
    loadErrorMessage,
    mergeSummary,
    setSummaryState,
    subscriptionContainerId,
    tearleads,
    view,
  ]);
}

export function useDocumentSummaries({
  documentKind,
  loadErrorMessage,
  sortSummaries,
  subscriptionContainerId,
}: UseDocumentSummariesInput) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const domainScope = appData.state.domainScope;
  const getCurrentScope = useCallback(
    () => tearleads.runtime.input().state.domainScope,
    [tearleads],
  );
  const { summaries, ready, setSummaryState } = useScopedDocumentSummaries(
    domainScope,
    getCurrentScope,
  );
  const resolvedSubscriptionContainerId =
    subscriptionContainerId === undefined
      ? appData.state.containerId
      : subscriptionContainerId;

  const { mergeSummary } = useDocumentSummaryMutations({
    documentKind,
    domainScope,
    setSummaryState,
  });

  usePersistedDocumentSummaries({
    documentKind,
    domainScope,
    loadErrorMessage,
    mergeSummary,
    setSummaryState,
    subscriptionContainerId: resolvedSubscriptionContainerId,
  });

  const sortedSummaries = useMemo(
    () => orderDocumentSummaries(summaries, sortSummaries),
    [summaries, sortSummaries],
  );

  return {
    mergeSummary,
    ready,
    summaries: sortedSummaries,
  };
}
