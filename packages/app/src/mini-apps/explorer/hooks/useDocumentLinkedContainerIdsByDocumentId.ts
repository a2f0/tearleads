import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { isIgnorableDatabaseWorkerError } from "../../../stores/explorer/documentRuntime";
import {
  areLinkedContainerIdMapsEqual,
  getRequestedDocumentIds,
} from "../../../stores/explorer/documentSummaryUtils";

// Teardown during an identity switch or database retry is not a failed load.
function reportProjectionLoadFailure(
  logError: (message: string | Error, cause?: unknown) => void,
  error: unknown,
): void {
  if (!isIgnorableDatabaseWorkerError(error)) {
    logError("Failed to load explorer linked container projections", error);
  }
}

function updateLinkedContainerIdsMap(
  currentMap: ReadonlyMap<string, ReadonlyArray<string>>,
  documentId: string,
  linkedContainerIds: ReadonlyArray<string>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const nextLinkedContainerIds = Array.from(new Set(linkedContainerIds)).sort();
  const currentLinkedContainerIds = currentMap.get(documentId);
  if (
    currentLinkedContainerIds &&
    currentLinkedContainerIds.length === nextLinkedContainerIds.length &&
    currentLinkedContainerIds.every(
      (containerId, index) => containerId === nextLinkedContainerIds[index],
    )
  ) {
    return currentMap;
  }

  const nextMap = new Map(currentMap);
  nextMap.set(documentId, nextLinkedContainerIds);
  return nextMap;
}

function useStableRequestedDocumentIds(
  documentSummaries: ReadonlyArray<DocumentSummary>,
): ReadonlyArray<string> {
  const nextRequestedDocumentIds = useMemo(
    () => getRequestedDocumentIds(documentSummaries),
    [documentSummaries],
  );
  // Keep a stable array reference when the sorted document ids are unchanged so
  // the load effect does not re-run on content-equal summary refreshes.
  const requestedDocumentIdsRef = useRef(nextRequestedDocumentIds);
  if (
    requestedDocumentIdsRef.current.length !==
      nextRequestedDocumentIds.length ||
    requestedDocumentIdsRef.current.some(
      (id, index) => id !== nextRequestedDocumentIds[index],
    )
  ) {
    requestedDocumentIdsRef.current = nextRequestedDocumentIds;
  }
  return requestedDocumentIdsRef.current;
}

export function useDocumentLinkedContainerIdsByDocumentId(params: {
  dbStatus: RuntimeSnapshot["infra"]["dbStatus"];
  documentQueries: ContainerDocumentQueries;
  documentLinkProjectionVersion: number;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  logError: (message: string | Error, cause?: unknown) => void;
}) {
  const {
    dbStatus,
    documentQueries,
    documentLinkProjectionVersion,
    documentSummaries,
    logError,
  } = params;
  const [linkedContainerIdsByDocumentId, setLinkedContainerIdsByDocumentId] =
    useState<ReadonlyMap<string, ReadonlyArray<string>>>(new Map());
  const linkedContainerIdsLoadVersionRef = useRef(0);
  // Read through a ref: the effect reports with the current logger without
  // re-running when a caller passes a new function identity.
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;
  const requestedDocumentIds = useStableRequestedDocumentIds(documentSummaries);
  const setLinkedContainerIdsForDocument = useCallback(
    (documentId: string, linkedContainerIds: ReadonlyArray<string>) => {
      setLinkedContainerIdsByDocumentId((currentMap) =>
        updateLinkedContainerIdsMap(currentMap, documentId, linkedContainerIds),
      );
    },
    [],
  );

  useEffect(() => {
    if (dbStatus !== "ready" || requestedDocumentIds.length === 0) {
      setLinkedContainerIdsByDocumentId((currentMap) =>
        currentMap.size === 0 ? currentMap : new Map(),
      );
      return;
    }

    let cancelled = false;
    const loadVersion = linkedContainerIdsLoadVersionRef.current + 1;
    linkedContainerIdsLoadVersionRef.current = loadVersion;
    void (async () => {
      try {
        const nextLinkedContainerIdsByDocumentId =
          await documentQueries.listLinkedContainerIdsByDocumentIds(
            requestedDocumentIds,
          );
        if (
          !cancelled &&
          linkedContainerIdsLoadVersionRef.current === loadVersion
        ) {
          setLinkedContainerIdsByDocumentId((currentMap) =>
            areLinkedContainerIdMapsEqual(
              currentMap,
              nextLinkedContainerIdsByDocumentId,
            )
              ? currentMap
              : nextLinkedContainerIdsByDocumentId,
          );
        }
      } catch (error: unknown) {
        if (!cancelled) reportProjectionLoadFailure(logErrorRef.current, error);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    dbStatus,
    documentQueries,
    documentLinkProjectionVersion,
    requestedDocumentIds,
  ]);

  return { linkedContainerIdsByDocumentId, setLinkedContainerIdsForDocument };
}
