import type { EngineClient, FileSaver, Tearleads } from "@tearleads/client-sdk";
import {
  ensureAuthenticatedEngineSyncSession,
  loadEngineDocumentSummary,
  readRecordField,
  runEngineRemoteContainerMutation,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { downloadBytesAsFile } from "../../utils/downloadFile";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  type DocumentProvenanceBundleState,
  IDLE_DOCUMENT_PROVENANCE_BUNDLE,
  parseVerifiedProvenanceBundleReport,
} from "./documentProvenanceBundle";

export interface DocumentProvenanceBundleControls {
  readonly state: DocumentProvenanceBundleState;
  /** Export a strict-witnessed `.tlproof` v1 bundle for this document. */
  readonly exportBundle: () => void;
  /** Cryptographically verify a user-selected `.tlproof` file offline. */
  readonly verifyBundleFile: (file: File) => void;
  /** Clear any shown export/verification result or error. */
  readonly reset: () => void;
}

const textEncoder = new TextEncoder();

async function exportBundleViaEngine(input: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient;
  readonly fileSaver: FileSaver;
  readonly localId: string;
  readonly signal: AbortSignal;
  readonly tearleads: Tearleads;
}): Promise<DocumentProvenanceBundleState> {
  const { apiBaseUrl, engineClient, fileSaver, localId, signal, tearleads } =
    input;
  const summary = await loadEngineDocumentSummary(engineClient, localId);
  if (!summary?.documentId) {
    return {
      action: "export",
      message: "This document has not been synced to the server yet.",
      status: "error",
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
    { signal },
  );
  const bundleJson = readRecordField(data, "bundleJson");
  const parsedReport = parseVerifiedProvenanceBundleReport(
    readRecordField(data, "report"),
  );
  if (typeof bundleJson !== "string" || parsedReport === null) {
    return {
      action: "export",
      message: "Exported provenance bundle response was incomplete.",
      status: "error",
    };
  }
  const fileName = `${summary.documentId}.tlproof`;
  await downloadBytesAsFile(fileSaver, {
    bytes: textEncoder.encode(bundleJson),
    fileName,
    mimeType: "application/json",
  });
  return { fileName, report: parsedReport, status: "exported" };
}

async function verifyBundleFileViaEngine(
  engineClient: EngineClient,
  file: File,
): Promise<DocumentProvenanceBundleState> {
  const bundleJson = await file.text();
  const res = await engineClient.dispatch({
    method: "verifyProvenanceBundle",
    params: { allowExpiredFreshness: true, bundleJson },
  });
  if (res.kind !== "provenanceBundleVerified") {
    return {
      action: "verify",
      message: "Unexpected engine verification response.",
      status: "error",
    };
  }
  const rawReport: unknown = JSON.parse(res.result.reportJson);
  const parsedReport = parseVerifiedProvenanceBundleReport(rawReport);
  if (parsedReport === null) {
    return {
      action: "verify",
      message: "Verified provenance report could not be decoded.",
      status: "error",
    };
  }
  return { fileName: file.name, report: parsedReport, status: "verified" };
}

function provenanceError(
  action: "export" | "verify",
  message: string,
): DocumentProvenanceBundleState {
  return { action, message, status: "error" };
}

export function useDocumentProvenanceBundle(params: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient | null;
  readonly localId: string;
  readonly tearleads: Tearleads;
}): DocumentProvenanceBundleControls {
  const { apiBaseUrl, engineClient, localId, tearleads } = params;
  const fileSaver = useFileSaver();
  const [state, setState] = useState<DocumentProvenanceBundleState>(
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
    setState(IDLE_DOCUMENT_PROVENANCE_BUNDLE);
    return () => {
      cancelInFlight();
    };
  }, [cancelInFlight, engineClient, localId]);

  const reset = useCallback(() => {
    cancelInFlight();
    setState(IDLE_DOCUMENT_PROVENANCE_BUNDLE);
  }, [cancelInFlight]);

  const exportBundle = useCallback(() => {
    if (!engineClient) {
      setState(
        provenanceError(
          "export",
          "Provenance export requires the Rust engine runtime.",
        ),
      );
      return;
    }
    if (!tearleads.network.online) {
      setState(
        provenanceError(
          "export",
          "Can't export a witnessed .tlproof bundle while offline.",
        ),
      );
      return;
    }
    const run = cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ status: "exporting" });
    exportBundleViaEngine({
      apiBaseUrl,
      engineClient,
      fileSaver,
      localId,
      signal: controller.signal,
      tearleads,
    }).then(
      (next) => {
        if (run === runCounter.current) setState(next);
      },
      (error: unknown) => {
        if (run === runCounter.current && !controller.signal.aborted) {
          setState(provenanceError("export", unknownErrorMessage(error)));
        }
      },
    );
  }, [apiBaseUrl, cancelInFlight, engineClient, fileSaver, localId, tearleads]);

  const verifyBundleFile = useCallback(
    (file: File) => {
      if (!engineClient) {
        setState(
          provenanceError(
            "verify",
            "Offline .tlproof verification requires the Rust engine runtime.",
          ),
        );
        return;
      }
      const run = cancelInFlight();
      setState({ fileName: file.name, status: "verifying" });
      verifyBundleFileViaEngine(engineClient, file).then(
        (next) => {
          if (run === runCounter.current) setState(next);
        },
        (error: unknown) => {
          if (run === runCounter.current) {
            setState(provenanceError("verify", unknownErrorMessage(error)));
          }
        },
      );
    },
    [cancelInFlight, engineClient],
  );

  return { exportBundle, reset, state, verifyBundleFile };
}
