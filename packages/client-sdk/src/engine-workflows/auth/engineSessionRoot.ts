import { CONTAINER_TREE_ENGINE_SLICE_ID } from "@tearleads/core/engine-wasm";
import {
  acknowledgeSessionRoot,
  localSessionRoot,
  ownsSelectedOrganization,
  sessionRootsAreUnanswered,
  sessionRootsContext,
} from "../../client/session/sessionRootAuthority";
import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "../../data/sqlite/availability/databaseBusyRetry";
import type { EngineClient } from "../../engine";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { Tearleads } from "../../Tearleads";
import { setUnfiledDocumentFolder } from "../documents/engineUnfiledDocuments";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import { resolveRootPublicKeys } from "./engineDeviceIdentityHelpers";
import {
  type SessionRootQuestion,
  type SessionRootReaderEvent,
  type SessionRootReaderState,
  transitionSessionRootReader,
} from "./engineSessionRootMachine";

interface SessionRootAnswer {
  readonly localRootContainerId: string | null;
  readonly rootContainerId: string | null;
}

/** The root made on this device that new documents may go to, or null. */
export function engineLocalRootContainerId(
  tearleads: Pick<Tearleads, "identity" | "session">,
): string | null {
  return localSessionRoot(
    tearleads.session.snapshot,
    tearleads.identity.signingFingerprint,
  );
}

const QUESTION_FIELDS = [
  "organizationId",
  "ownerUserId",
  "rootSigningPublicKey",
  "signingFingerprint",
  "userId",
] as const satisfies ReadonlyArray<keyof SessionRootQuestion>;

function currentQuestion(tearleads: Tearleads): SessionRootQuestion | null {
  const { signingFingerprint } = tearleads.identity;
  if (!signingFingerprint) return null;
  const { defaultOrganizationId, organizationId, userId } =
    tearleads.session.snapshot;
  // The user signed the root of their own organization. One that is not known
  // to be founded by somebody else has to meet that rule too.
  const isOwn =
    defaultOrganizationId === null || organizationId === defaultOrganizationId;
  const resolvedOrgId = userId === null ? null : organizationId;
  const rootSigningPublicKey =
    resolvedOrgId === null
      ? (resolveRootPublicKeys(tearleads.identity)
          ?.rootSigningPublicKeyBase64 ?? null)
      : null;
  return {
    organizationId: resolvedOrgId,
    ownerUserId: isOwn ? userId : null,
    rootSigningPublicKey,
    signingFingerprint,
    userId,
  };
}

function sameQuestion(
  left: SessionRootQuestion,
  right: SessionRootQuestion | null,
): boolean {
  return (
    right !== null && QUESTION_FIELDS.every((key) => left[key] === right[key])
  );
}

async function askEngine(
  client: EngineClient,
  identityTrustDomain: string,
  question: SessionRootQuestion,
): Promise<SessionRootAnswer | null> {
  const res = await client.dispatch({
    input: {
      identityTrustDomain,
      organizationId: question.organizationId,
      ownerUserId: question.ownerUserId,
      ...(question.rootSigningPublicKey !== null
        ? { rootSigningPublicKey: question.rootSigningPublicKey }
        : {}),
    },
    method: "getOrganizationRoot",
  });
  return res.kind === "organizationRoot" ? res.root : null;
}

function reportContradictedRoot(
  client: EngineClient,
  tearleads: Tearleads,
  trustDomain: string,
  question: SessionRootQuestion,
  storedRootId: string,
): void {
  void client
    .dispatch({
      input: {
        code: "object_mismatch",
        objectId: storedRootId,
        objectKind: "container",
        operation: "session.root.acknowledge",
        organizationId: question.organizationId,
        trustDomain,
      },
      method: "recordSecurityIncident",
    })
    .catch((error: unknown) =>
      tearleads.logError("Failed to record a refused session root", error),
    );
}

/**
 * Decides and commits in one synchronous step, so that an overlapping sign-in
 * or choice of organization cannot be overwritten by an older answer.
 */
function commitAnswer(
  client: EngineClient,
  tearleads: Tearleads,
  trustDomain: string,
  question: SessionRootQuestion,
  answer: SessionRootAnswer,
): void {
  const { session } = tearleads;
  const { organizationId, signingFingerprint, userId } = question;
  const known = session.snapshot.rootAcknowledgments;
  let acknowledged = known;
  if (organizationId !== null && userId !== null) {
    const { contradicted, rootAcknowledgments } = acknowledgeSessionRoot(
      known,
      {
        organizationId,
        rootContainerId: answer.rootContainerId,
        signingFingerprint,
        userId,
      },
    );
    acknowledged = rootAcknowledgments;
    if (contradicted)
      reportContradictedRoot(
        client,
        tearleads,
        trustDomain,
        question,
        contradicted,
      );
  }
  session.setContext(
    sessionRootsContext(session.snapshot, {
      localRoot: {
        containerId: answer.localRootContainerId,
        signingFingerprint,
      },
      ...(acknowledged === known ? {} : { rootAcknowledgments: acknowledged }),
    }),
  );
}

/** An answer without any root, which lets the page make a local one. */
function namesNoRoot(answer: SessionRootAnswer): boolean {
  return (
    answer.rootContainerId === null && answer.localRootContainerId === null
  );
}

/** Pause before retrying a session-root read after SQLite reports busy. */
const BUSY_SESSION_ROOT_RETRY_MS = 1_000;
const SQLITE_BUSY_PATTERN = /\bSQLITE_BUSY\b|database is locked/i;

function isBusyReadError(error: unknown): boolean {
  if (classifyDatabaseFailure(error) === "busy") return true;
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (SQLITE_BUSY_PATTERN.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

async function readSessionRootAnswer(
  client: EngineClient,
  tearleads: Tearleads,
  trustDomain: string,
  question: SessionRootQuestion,
  getState: () => SessionRootReaderState,
  dispatch: (event: SessionRootReaderEvent) => void,
): Promise<void> {
  const stillAsking = () => {
    const state = getState();
    return (
      state.status === "reading" &&
      state.question === question &&
      sameQuestion(question, currentQuestion(tearleads))
    );
  };
  let retryBusy = false;
  const answer = await retryWhileDatabaseBusy(
    () => askEngine(client, trustDomain, question),
    { isCurrent: stillAsking },
  ).catch((error: unknown) => {
    if (
      getState().status === "stopped" ||
      isEngineLostError(error) ||
      classifyDatabaseFailure(error) === "unavailable" ||
      !stillAsking()
    )
      return null;
    if (isBusyReadError(error)) {
      retryBusy = true;
      return null;
    }
    tearleads.logError("Failed to read the root of the session", error);
    return null;
  });
  const state = getState();
  const isCurrent =
    stillAsking() &&
    // The folders changed meanwhile, so "none" may be out of date. A root that
    // was found stays one, and a long sync must not hold it back.
    !(
      state.status === "reading" &&
      state.stale &&
      answer !== null &&
      namesNoRoot(answer)
    );
  try {
    if (answer && isCurrent) {
      dispatch({ question, type: "answered" });
      commitAnswer(client, tearleads, trustDomain, question, answer);
    }
  } finally {
    dispatch({
      next: currentQuestion(tearleads),
      question,
      type: retryBusy ? "busy" : "read",
    });
  }
}

function publishUnfiledFolder(
  client: EngineClient,
  tearleads: Tearleads,
): void {
  setUnfiledDocumentFolder(
    client,
    {
      containerId: tearleads.session.documentContainerId,
      isOwn: ownsSelectedOrganization(tearleads.session.snapshot),
      organizationId: tearleads.session.organizationId,
    },
    tearleads.logError,
  );
}

/**
 * Keeps the session's acknowledged root in step with what the engine has
 * verified. Answers to a sign-in are not signed, so they never name it
 * (`SystemDestination.tla::RefuseRootSwap`). Returns the unsubscribe function.
 */
export function bindEngineSessionRoot(
  client: EngineClient,
  tearleads: Tearleads,
  options: { readonly apiBaseUrl: string },
): () => void {
  const trustDomain =
    resolveCanonicalApiOrigin(options.apiBaseUrl) ?? options.apiBaseUrl;
  let state: SessionRootReaderState = { status: "idle" };
  let busyPause: ReturnType<typeof setTimeout> | undefined;
  const dispatch = (event: SessionRootReaderEvent) => {
    const previous = state;
    const next = transitionSessionRootReader(previous, event);
    if (next === previous) return;
    state = next;
    if (previous.status === "waitingBusy") clearTimeout(busyPause);
    if (state.status === "waitingBusy") {
      const { question } = state;
      busyPause = setTimeout(
        () =>
          dispatch({
            next: currentQuestion(tearleads),
            question,
            type: "busyPauseEnded",
          }),
        BUSY_SESSION_ROOT_RETRY_MS,
      );
    }
    if (
      state.status === "reading" &&
      (previous.status !== "reading" || previous.question !== state.question)
    )
      void readSessionRootAnswer(
        client,
        tearleads,
        trustDomain,
        state.question,
        () => state,
        dispatch,
      );
  };
  let asked = currentQuestion(tearleads);
  let seen = tearleads.session.snapshot;
  const onSession = () => {
    publishUnfiledFolder(client, tearleads);
    const question = currentQuestion(tearleads);
    const { snapshot } = tearleads.session;
    // A restore or a reset by somebody else, not the commit of an answer.
    const rootsReplaced =
      state.status !== "committing" &&
      (snapshot.localRoot !== seen.localRoot ||
        snapshot.rootAcknowledgments !== seen.rootAcknowledgments);
    seen = snapshot;
    const isUnanswered =
      rootsReplaced &&
      question !== null &&
      sessionRootsAreUnanswered(snapshot, question.signingFingerprint);
    if (
      !isUnanswered &&
      (asked ? sameQuestion(asked, question) : question === null)
    )
      return;
    asked = question;
    dispatch({ question, type: "changed" });
  };
  const askAgain = () => {
    // A document that could not be filed may fit in now.
    publishUnfiledFolder(client, tearleads);
    dispatch({ question: currentQuestion(tearleads), type: "changed" });
  };
  const unsubscribers = [
    tearleads.session.subscribe(onSession),
    tearleads.identity.subscribe(onSession),
    client.subscribe(CONTAINER_TREE_ENGINE_SLICE_ID, askAgain),
    // The engine before this one may have left a question unanswered.
    client.onEngineRestart?.(askAgain),
  ];
  publishUnfiledFolder(client, tearleads);
  dispatch({ question: asked, type: "changed" });
  return () => {
    dispatch({ type: "stopped" });
    setUnfiledDocumentFolder(client, null, tearleads.logError);
    for (const unsubscribe of unsubscribers) unsubscribe?.();
  };
}
