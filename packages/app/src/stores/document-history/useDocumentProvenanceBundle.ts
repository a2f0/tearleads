import type { EngineClient, FileSaver, Tearleads } from "@tearleads/client-sdk";
import {
  ensureAuthenticatedEngineSyncSession,
  loadEngineDocumentSummary,
  readRecordField,
  runEngineRemoteContainerMutation,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { downloadBytesAsFile } from "../../utils/downloadFile";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  parseVerifiedProvenanceBundleReport,
  type VerifiedProvenanceBundleSummary,
} from "./documentProvenanceBundle";
import {
  type DocumentProvenanceBundleEvent,
  type DocumentProvenanceBundleState,
  IDLE_DOCUMENT_PROVENANCE_BUNDLE,
  transitionDocumentProvenanceBundle,
} from "./documentProvenanceBundleMachine";

export interface DocumentProvenanceBundleControls {
  readonly state: DocumentProvenanceBundleState;
  /** Remote document ID currently open in the History panel, when synced. */
  readonly openDocumentId?: string | null;
  /** Export a strict-witnessed `.tlproof` v1 bundle for this document. */
  readonly exportBundle: () => void;
  /** Cryptographically verify a user-selected `.tlproof` file offline. */
  readonly verifyBundleFile: (file: File) => void;
  /** Clear any shown export/verification result or error. */
  readonly reset: () => void;
}

const textEncoder = new TextEncoder();
const MAX_PROVENANCE_BUNDLE_BYTES = 64 * 1024 * 1024;
const PROVENANCE_EXPORT_TIMEOUT_MS = 600_000;

type ExportOutcome =
  | {
      readonly ok: true;
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | { readonly ok: false; readonly message: string };

async function exportBundleViaEngine(input: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient;
  readonly fileSaver: FileSaver;
  readonly localId: string;
  readonly signal: AbortSignal;
  readonly tearleads: Tearleads;
}): Promise<ExportOutcome> {
  const { apiBaseUrl, engineClient, fileSaver, localId, signal, tearleads } =
    input;
  const summary = await loadEngineDocumentSummary(engineClient, localId);
  if (!summary?.documentId) {
    return {
      message: "This document has not been synced to the server yet.",
      ok: false,
    };
  }
  await ensureAuthenticatedEngineSyncSession(
    engineClient,
    apiBaseUrl,
    tearleads,
  );
  const data = await runEngineRemoteContainerMutation(
    engineClient,
    {
      documentId: summary.documentId,
      operation: "exportDocumentProvenance",
    },
    { signal, timeoutMs: PROVENANCE_EXPORT_TIMEOUT_MS },
  );
  const bundleJson = readRecordField(data, "bundleJson");
  const parsedReport = parseVerifiedProvenanceBundleReport(
    readRecordField(data, "report"),
  );
  if (typeof bundleJson !== "string" || parsedReport === null) {
    return {
      message: "Exported provenance bundle response was incomplete.",
      ok: false,
    };
  }
  if (signal.aborted) {
    return {
      message: "Provenance export was cancelled.",
      ok: false,
    };
  }
  const fileName = `${summary.documentId}.tlproof`;
  await downloadBytesAsFile(fileSaver, {
    bytes: textEncoder.encode(bundleJson),
    fileName,
    mimeType: "application/json",
  });
  return { fileName, ok: true, report: parsedReport };
}

type VerifyOutcome =
  | {
      readonly ok: true;
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | { readonly ok: false; readonly message: string };

async function verifyBundleFileViaEngine(
  engineClient: EngineClient,
  file: File,
): Promise<VerifyOutcome> {
  if (file.size > MAX_PROVENANCE_BUNDLE_BYTES) {
    return {
      message: "Provenance bundle exceeds the 64 MiB verification limit.",
      ok: false,
    };
  }
  const bundleJson = await file.text();
  const res = await engineClient.dispatch({
    method: "verifyProvenanceBundle",
    params: { allowExpiredFreshness: true, bundleJson },
  });
  if (res.kind !== "provenanceBundleVerified") {
    return {
      message: "Unexpected engine verification response.",
      ok: false,
    };
  }
  const rawReport: unknown = JSON.parse(res.result.reportJson);
  const parsedReport = parseVerifiedProvenanceBundleReport(rawReport);
  if (parsedReport === null) {
    return {
      message: "Verified provenance report could not be decoded.",
      ok: false,
    };
  }
  return { fileName: file.name, ok: true, report: parsedReport };
}

function exportOutcomeToEvent(
  runId: number,
  outcome: ExportOutcome,
): DocumentProvenanceBundleEvent {
  return outcome.ok
    ? {
        fileName: outcome.fileName,
        report: outcome.report,
        runId,
        type: "export_succeeded",
      }
    : { message: outcome.message, runId, type: "export_failed" };
}

function verifyOutcomeToEvent(
  runId: number,
  outcome: VerifyOutcome,
): DocumentProvenanceBundleEvent {
  return outcome.ok
    ? {
        fileName: outcome.fileName,
        report: outcome.report,
        runId,
        type: "verify_succeeded",
      }
    : { message: outcome.message, runId, type: "verify_failed" };
}

function startExportTask(input: {
  readonly apiBaseUrl: string | undefined;
  readonly controller: AbortController;
  readonly dispatch: (event: DocumentProvenanceBundleEvent) => void;
  readonly engineClient: EngineClient;
  readonly fileSaver: FileSaver;
  readonly localId: string;
  readonly runId: number;
  readonly tearleads: Tearleads;
}): void {
  const { controller, dispatch, runId } = input;
  dispatch({ runId, type: "start_export" });
  exportBundleViaEngine({
    apiBaseUrl: input.apiBaseUrl,
    engineClient: input.engineClient,
    fileSaver: input.fileSaver,
    localId: input.localId,
    signal: controller.signal,
    tearleads: input.tearleads,
  }).then(
    (outcome) => {
      if (!controller.signal.aborted) {
        dispatch(exportOutcomeToEvent(runId, outcome));
      }
    },
    (error: unknown) => {
      if (!controller.signal.aborted) {
        dispatch({
          message: unknownErrorMessage(error),
          runId,
          type: "export_failed",
        });
      }
    },
  );
}

function startVerifyTask(input: {
  readonly dispatch: (event: DocumentProvenanceBundleEvent) => void;
  readonly engineClient: EngineClient;
  readonly file: File;
  readonly runId: number;
}): void {
  const { dispatch, engineClient, file, runId } = input;
  dispatch({ fileName: file.name, runId, type: "start_verify" });
  verifyBundleFileViaEngine(engineClient, file).then(
    (outcome) => dispatch(verifyOutcomeToEvent(runId, outcome)),
    (error: unknown) =>
      dispatch({
        message: unknownErrorMessage(error),
        runId,
        type: "verify_failed",
      }),
  );
}

export function useDocumentProvenanceBundle(params: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient | null;
  readonly localId: string;
  readonly openDocumentId?: string | null;
  readonly tearleads: Tearleads;
}): DocumentProvenanceBundleControls {
  const { apiBaseUrl, engineClient, localId, openDocumentId, tearleads } =
    params;
  const fileSaver = useFileSaver();
  const [state, dispatch] = useReducer(
    transitionDocumentProvenanceBundle,
    IDLE_DOCUMENT_PROVENANCE_BUNDLE,
  );
  const runCounter = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const cancelInFlight = useCallback(() => {
    runCounter.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    return runCounter.current;
  }, []);

  useEffect(() => {
    dispatch({ type: "reset" });
    return () => {
      cancelInFlight();
    };
  }, [cancelInFlight, engineClient, localId]);

  const reset = useCallback(() => {
    cancelInFlight();
    dispatch({ type: "reset" });
  }, [cancelInFlight]);

  const exportBundle = useCallback(() => {
    if (!engineClient || !tearleads.network.online) {
      cancelInFlight();
      dispatch({
        action: "export",
        message: !engineClient
          ? "Provenance export requires the Rust engine runtime."
          : "Can't export a witnessed .tlproof bundle while offline.",
        type: "fail_immediately",
      });
      return;
    }
    const runId = cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    startExportTask({
      apiBaseUrl,
      controller,
      dispatch,
      engineClient,
      fileSaver,
      localId,
      runId,
      tearleads,
    });
  }, [apiBaseUrl, cancelInFlight, engineClient, fileSaver, localId, tearleads]);

  const verifyBundleFile = useCallback(
    (file: File) => {
      if (!engineClient) {
        cancelInFlight();
        dispatch({
          action: "verify",
          message:
            "Offline .tlproof verification requires the Rust engine runtime.",
          type: "fail_immediately",
        });
        return;
      }
      const runId = cancelInFlight();
      startVerifyTask({ dispatch, engineClient, file, runId });
    },
    [cancelInFlight, engineClient],
  );

  return {
    exportBundle,
    openDocumentId: openDocumentId ?? null,
    reset,
    state,
    verifyBundleFile,
  };
}
