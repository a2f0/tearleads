import { CONTAINER_TREE_ENGINE_SLICE_ID } from "@tearleads/core/engine-wasm";
import {
  acknowledgeSessionRoot,
  localSessionRoot,
  sessionRootsAreUnanswered,
  sessionRootsContext,
} from "../../client/session/sessionRootAuthority";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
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
  return {
    organizationId: userId === null ? null : organizationId,
    ownerUserId: isOwn ? userId : null,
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
  const read = async (question: SessionRootQuestion): Promise<void> => {
    const answer = await askEngine(client, trustDomain, question).catch(
      () => null,
    );
    const isCurrent =
      state.status === "reading" &&
      state.question === question &&
      sameQuestion(question, currentQuestion(tearleads)) &&
      // The folders changed meanwhile, so "none" may be out of date. A root that
      // was found stays one, and a long sync must not hold it back.
      !(state.stale && answer !== null && namesNoRoot(answer));
    try {
      if (answer && isCurrent)
        commitAnswer(client, tearleads, trustDomain, question, answer);
    } finally {
      // Last, so that the commit itself does not count as a new question.
      dispatch({ next: currentQuestion(tearleads), question, type: "read" });
    }
  };
  const dispatch = (event: SessionRootReaderEvent) => {
    const previous = state;
    state = transitionSessionRootReader(previous, event);
    if (
      state.status === "reading" &&
      (previous.status !== "reading" || previous.question !== state.question)
    )
      void read(state.question);
  };
  let asked = currentQuestion(tearleads);
  const onSession = () => {
    const question = currentQuestion(tearleads);
    const unanswered =
      question !== null &&
      state.status === "idle" &&
      sessionRootsAreUnanswered(
        tearleads.session.snapshot,
        question.signingFingerprint,
      );
    if (
      !unanswered &&
      (asked ? sameQuestion(asked, question) : question === null)
    )
      return;
    asked = question;
    dispatch({ question, type: "changed" });
  };
  const unsubscribers = [
    tearleads.session.subscribe(onSession),
    tearleads.identity.subscribe(onSession),
    client.subscribe(CONTAINER_TREE_ENGINE_SLICE_ID, () =>
      dispatch({ question: currentQuestion(tearleads), type: "changed" }),
    ),
  ];
  dispatch({ question: asked, type: "changed" });
  return () => {
    dispatch({ type: "stopped" });
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
