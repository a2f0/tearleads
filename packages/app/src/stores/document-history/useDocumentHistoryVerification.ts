import {
  type DocumentHistory,
  type DocumentHistoryVerification,
  type DocumentHistoryVerifiedRange,
  type DocumentHistoryVersion,
  DocumentRawHistoryUnavailableError,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { ensureAuthenticatedEngineSyncSession } from "../../providers/engine/engineAuthSessionHelpers";
import { runEngineRemoteContainerMutation } from "../../providers/engine/engineContainerRemoteWorkflow";
import { openEngineDocumentHistoryFromSnapshot } from "../../providers/engine/engineDocumentHistory";
import { loadEngineDocumentSummary } from "../../providers/engine/engineDocumentQueries";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
} from "../../providers/engine/engineRemoteWorkflow";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  type DocumentHistoryVerificationEvent,
  type DocumentHistoryVerificationState,
  IDLE_DOCUMENT_HISTORY_VERIFICATION,
  transitionDocumentHistoryVerification,
} from "./documentHistoryVerificationMachine";

export interface DocumentHistoryVerificationControls {
  readonly state: DocumentHistoryVerificationState;
  /** Check the capture against the signed uploads the server holds. */
  readonly verify: () => void;
}

function parseHistoryVersion(value: unknown): DocumentHistoryVersion | null {
  if (!Array.isArray(value)) return null;
  const entries: Array<{ readonly counter: number; readonly peerId: string }> =
    [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    const peerId = readRecordField(item, "peerId");
    const counter = readRecordField(item, "counter");
    if (typeof peerId !== "string" || typeof counter !== "number") {
      return null;
    }
    entries.push({ counter, peerId });
  }
  return entries;
}

function parseVerifiedRanges(
  value: unknown,
): ReadonlyArray<DocumentHistoryVerifiedRange> | null {
  if (!Array.isArray(value)) return null;
  const ranges: DocumentHistoryVerifiedRange[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    const authorityKind = readRecordField(item, "authorityKind");
    const createdAt = readRecordField(item, "createdAt");
    const endCounter = readRecordField(item, "endCounter");
    const peerId = readRecordField(item, "peerId");
    const signedAt = readRecordField(item, "signedAt");
    const startCounter = readRecordField(item, "startCounter");
    const updateId = readRecordField(item, "updateId");
    const writerKeyFingerprint = readRecordField(item, "writerKeyFingerprint");
    const writerUserId = readRecordField(item, "writerUserId");
    if (
      authorityKind !== "direct" ||
      typeof createdAt !== "string" ||
      typeof endCounter !== "number" ||
      typeof peerId !== "string" ||
      typeof signedAt !== "string" ||
      typeof startCounter !== "number" ||
      typeof updateId !== "string" ||
      typeof writerKeyFingerprint !== "string" ||
      typeof writerUserId !== "string"
    ) {
      return null;
    }
    ranges.push({
      authorityKind,
      createdAt,
      endCounter,
      peerId,
      signedAt,
      startCounter,
      updateId,
      writerKeyFingerprint,
      writerUserId,
    });
  }
  return ranges;
}

function mapEngineVerifyErrorToUnavailable(
  error: unknown,
  signal: AbortSignal,
): DocumentHistoryVerification | null {
  if (signal.aborted) {
    return { reason: "interrupted", status: "unavailable" };
  }
  if (!(error instanceof EngineRemoteWorkflowError)) {
    return null;
  }
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    return { reason: "rejected", status: "unavailable" };
  }
  const code = error.errorCode?.toLowerCase() ?? "";
  const message = error.message.toLowerCase();
  if (
    code.includes("aborted") ||
    message.includes("aborted") ||
    message.includes("session user changed")
  ) {
    return { reason: "interrupted", status: "unavailable" };
  }
  if (
    code.includes("key") ||
    message.includes("content key") ||
    message.includes("dek") ||
    message.includes("epoch")
  ) {
    return {
      contentKeyEpoch: 0,
      error: new DocumentRawHistoryUnavailableError(0, error),
      reason: "epoch_key_unreachable",
      status: "unavailable",
    };
  }
  if (
    code.includes("network") ||
    code.includes("offline") ||
    message.includes("network") ||
    message.includes("fetch")
  ) {
    return { reason: "offline", status: "unavailable" };
  }
  return { reason: "unsettled", status: "unavailable" };
}

async function parseEngineVerifyOutcome(
  data: Readonly<Record<string, unknown>>,
  input: {
    readonly engineClient: EngineClient;
    readonly localId: string;
    readonly log: (message: string) => void;
    readonly signal: AbortSignal;
  },
): Promise<DocumentHistoryVerification> {
  const status = readRecordField(data, "status");
  if (status === "unavailable") {
    const reason = readRecordField(data, "reason");
    if (reason !== "not_synced" && reason !== "unsettled") {
      input.log(
        `Unexpected engine document history verification unavailable reason: ${String(reason)}`,
      );
    }
    return {
      reason: reason === "not_synced" ? "not_synced" : "unsettled",
      status: "unavailable",
    };
  }
  const localVersion = parseHistoryVersion(
    readRecordField(data, "localVersion"),
  );
  const ranges = parseVerifiedRanges(readRecordField(data, "ranges"));
  const serverAhead = readRecordField(data, "serverAhead");
  const voidUpdateCount = readRecordField(data, "voidUpdateCount");
  if (
    localVersion === null ||
    ranges === null ||
    typeof serverAhead !== "boolean" ||
    typeof voidUpdateCount !== "number"
  ) {
    input.log(
      "Malformed engine document history verification payload; falling back to unsettled",
    );
    return { reason: "unsettled", status: "unavailable" };
  }
  const report = { localVersion, ranges, serverAhead, voidUpdateCount };
  if (status === "verified") {
    return { ...report, status: "verified" };
  }
  if (status !== "mismatch") {
    input.log(
      `Unexpected engine document history verification status: ${String(status)}`,
    );
    return { reason: "unsettled", status: "unavailable" };
  }
  const signedSnapshotBase64 = readRecordField(data, "signedSnapshotBase64");
  if (typeof signedSnapshotBase64 !== "string") {
    input.log(
      "Engine document history verification mismatch omitted signedSnapshotBase64",
    );
    return { reason: "unsettled", status: "unavailable" };
  }
  const signed = await openEngineDocumentHistoryFromSnapshot(
    input.engineClient,
    input.localId,
    signedSnapshotBase64,
  );
  if (input.signal.aborted) {
    signed?.close();
    return { reason: "interrupted", status: "unavailable" };
  }
  if (!signed) {
    input.log(
      "Failed to open detached engine history viewer from signed mismatch snapshot",
    );
    return { reason: "unsettled", status: "unavailable" };
  }
  return { ...report, signed, status: "mismatch" };
}

async function verifyHistoryViaEngine(input: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient;
  readonly localId: string;
  readonly signal: AbortSignal;
  readonly tearleads: Tearleads;
}): Promise<DocumentHistoryVerification> {
  const { apiBaseUrl, engineClient, localId, signal, tearleads } = input;
  const summary = await loadEngineDocumentSummary(engineClient, localId);
  if (!summary?.documentId) {
    return { reason: "not_synced", status: "unavailable" };
  }
  if (!tearleads.network.online) {
    return { reason: "offline", status: "unavailable" };
  }
  if (signal.aborted) {
    return { reason: "interrupted", status: "unavailable" };
  }
  try {
    await ensureAuthenticatedEngineSyncSession(
      engineClient,
      apiBaseUrl,
      tearleads,
    );
    const data = await runEngineRemoteContainerMutation(
      engineClient,
      {
        documentId: summary.documentId,
        localId,
        operation: "verifyDocumentHistory",
      },
      { signal },
    );
    if (signal.aborted) {
      return { reason: "interrupted", status: "unavailable" };
    }
    return await parseEngineVerifyOutcome(data, {
      engineClient,
      localId,
      log: tearleads.log,
      signal,
    });
  } catch (error: unknown) {
    const mapped = mapEngineVerifyErrorToUnavailable(error, signal);
    if (mapped) return mapped;
    throw error;
  }
}

/**
 * The machine, held in a ref so an event sent after the caller unmounted is
 * still judged and its effects still run: a check that comes back late may
 * bring a signed replay that has to be closed. `state` is its copy for
 * rendering.
 */
function useVerificationMachine(): {
  readonly beginRun: () => {
    readonly run: number;
    readonly signal: AbortSignal;
  };
  readonly send: (event: DocumentHistoryVerificationEvent) => void;
  readonly state: DocumentHistoryVerificationState;
} {
  const machine = useRef(IDLE_DOCUMENT_HISTORY_VERIFICATION);
  const [state, setState] = useState(IDLE_DOCUMENT_HISTORY_VERIFICATION);
  const lastRun = useRef(0);
  // One per check, so a stopped check is told at its next page.
  const aborts = useRef(new Map<number, AbortController>());

  const send = useCallback((event: DocumentHistoryVerificationEvent) => {
    const step = transitionDocumentHistoryVerification(machine.current, event);
    machine.current = step.state;
    setState(step.state);
    for (const effect of step.effects) {
      if (effect.type === "close-signed") {
        effect.signed.close();
      } else {
        aborts.current.get(effect.run)?.abort();
      }
    }
    // A check that has come back, stopped or not, has no use for its signal.
    if (event.type === "settled" || event.type === "failed") {
      aborts.current.delete(event.run);
    }
  }, []);

  const beginRun = useCallback(() => {
    lastRun.current += 1;
    const controller = new AbortController();
    aborts.current.set(lastRun.current, controller);
    return { run: lastRun.current, signal: controller.signal };
  }, []);

  return { beginRun, send, state };
}

/**
 * Check a History capture against the signed uploads the server holds, when
 * asked. `capture` is this device's open capture, or null while there is
 * none. A check belongs to the capture it was asked about: when that capture
 * is replaced (History reloads after a restore or "Load newer edits", or the
 * database or account changes) or the caller unmounts, the check in flight is
 * stopped, its verdict forgotten, and a signed replay it brought is closed.
 * The caller must take a signed replay off screen before any of those.
 */
export function useDocumentHistoryVerification(
  localId: string,
  capture: DocumentHistory | null,
): DocumentHistoryVerificationControls {
  const tearleads = useTearleads();
  const { documents } = tearleads;
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const { beginRun, send, state } = useVerificationMachine();

  useEffect(
    () => () => send({ type: "capture-changed" }),
    // Run on every change of what a check reads, and on unmount.
    [capture, documents, engineClient, localId, send],
  );

  const verify = useCallback(() => {
    if (capture === null) return;
    // Read before a run begins: a throw here must not leave one open.
    const captureVersion = capture.versionAt(capture.stops.length - 1);
    const { run, signal } = beginRun();
    send({ captureVersion, run, type: "requested" });
    // A call that throws at once ends in `failed`, as a rejection does.
    const started = (): Promise<DocumentHistoryVerification | null> => {
      try {
        if (engineClient) {
          return verifyHistoryViaEngine({
            apiBaseUrl,
            engineClient,
            localId,
            signal,
            tearleads,
          });
        }
        return documents.verifyHistory(localId, {
          onProgress: (progress) => send({ progress, run, type: "progressed" }),
          signal,
        });
      } catch (error) {
        return Promise.reject(error);
      }
    };
    started().then(
      (result) => send({ result, run, type: "settled" }),
      (error: unknown) =>
        send({ message: unknownErrorMessage(error), run, type: "failed" }),
    );
  }, [
    apiBaseUrl,
    beginRun,
    capture,
    documents,
    engineClient,
    localId,
    send,
    tearleads,
  ]);

  return { state, verify };
}
