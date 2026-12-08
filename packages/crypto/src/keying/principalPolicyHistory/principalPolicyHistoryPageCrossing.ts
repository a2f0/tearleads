import type { SignatureObligation } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { keyingRefusalToError } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  CHECKPOINT_FIELDS,
  crossEntry,
  crossSigners,
  HEAD_FIELDS,
  pickAuthority,
} from "../principalPolicy/principalPolicyCrossing";
import { pick } from "../principalPolicy/principalPolicyStateCrossing";
import {
  orderedEntry,
  type StreamedPolicyEntry,
} from "../principalPolicy/principalPolicyStreamCrossing";
import type { PrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";
import type { PrincipalHistoryIndexNode } from "./principalPolicyHistoryIndex";
import {
  collectPageSigners,
  type DetachedPageEvidence,
  prepareDetachedPageRun,
  refuseNonArrayPageEntries,
  type WalkPrevious,
} from "./principalPolicyHistoryPageDetached";
import type {
  AppendedPrincipalHistoryIndex,
  PrincipalHistoryPageInput,
  VerifiedPrincipalHistoryPage,
} from "./principalPolicyHistoryPageTypes";
import {
  type PageRunEvent,
  type PageWalkState,
  pageWalkTransition,
  startPageWalk,
} from "./principalPolicyHistoryPageWalkMachine";
import { PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT } from "./principalPolicyHistoryTypes";

/*
 * How a history page crosses into `@tearleads/core`: in runs of its entries,
 * each with what the verifier holds behind it. A page that fits one request
 * is one run. Oversized entries, transition diffs, external authorities, and
 * signer keys stream through `StepPrincipalPolicy` into detached handles so
 * every page always verifies inside `@tearleads/core`.
 *
 * Refusal ordering matches single-request verification: every entry and link,
 * then that each state's signature can be checked, then the signatures, then
 * the local checkpoint.
 */

type Response = ReturnType<
  typeof principalKeyingClient.verifyPrincipalPolicyHistoryPage
>;
type RunAccepted = Extract<Response["outcome"], { case: "value" }>["value"];
type Run = NonNullable<RunAccepted["run"]>;
type IndexStep = NonNullable<RunAccepted["index"]>;

const DIGEST_BYTES = 32;

/**
 * A page the core walked to its end: accepted if every obligation holds, or
 * refused. Only an accepted page holds what a verifier publishes.
 */
export type WalkedHistoryPage =
  | {
      readonly status: "accepted";
      readonly page: VerifiedPrincipalHistoryPage;
      /** The signature of each state of the page, in order. */
      readonly obligations: readonly SignatureObligation[];
    }
  | Exclude<PageWalkState, { status: "accepting" }>;

function fault(what: string): never {
  throw new Error(`@tearleads/core ${what}`);
}

function digestHex(digest: Uint8Array): string {
  if (digest.byteLength !== DIGEST_BYTES) {
    fault("answered with a digest of the wrong size");
  }
  return bytesToHex(digest);
}

/** The nodes a run made, each as 96 bytes: its hash and its two children. */
function indexNodes(packed: Uint8Array): PrincipalHistoryIndexNode[] {
  if (packed.byteLength % (3 * DIGEST_BYTES) !== 0) {
    fault("answered with a malformed list of index nodes");
  }
  const nodes: PrincipalHistoryIndexNode[] = [];
  for (let at = 0; at < packed.byteLength; at += 3 * DIGEST_BYTES) {
    const hashAt = (offset: number) =>
      digestHex(packed.subarray(at + offset, at + offset + DIGEST_BYTES));
    nodes.push({
      hash: hashAt(0),
      leftHash: hashAt(DIGEST_BYTES),
      rightHash: hashAt(2 * DIGEST_BYTES),
    });
  }
  return nodes;
}

function areTheSameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

function toWalkPrevious(
  raw: PrincipalPolicyStateChainEntry | undefined,
): WalkPrevious {
  if (raw === undefined) return { status: "none" };
  const crossed = crossEntry(raw);
  return crossed
    ? { status: "inline", raw, crossed }
    : { status: "detached_only", raw };
}

/** What the walk of a page has reached: the verifier's state behind it. */
interface Walk {
  previous: WalkPrevious;
  latestAuthority: PrincipalStateExternalAuthority | null;
  state: PageWalkState;
}

/** The entries of a run the core walked, normalized as it answers. */
function readRun(
  walk: Walk,
  given: readonly StreamedPolicyEntry[],
  run: Run | undefined,
) {
  if (!run || run.entries.length !== given.length) {
    fault("answered for a history page run it was not given");
  }
  const entries = given.map((entry, index) =>
    orderedEntry(
      entry,
      run.entries[index],
      "@tearleads/core lost a history page entry",
    ),
  );
  if (run.latestAuthorityEntry !== undefined) {
    const cited = entries[run.latestAuthorityEntry]?.state.externalAuthority;
    if (!cited) {
      fault("named an external authority citation no entry holds");
    }
    walk.latestAuthority = cited;
  }
  if (run.signerBundles.length !== given.length) {
    fault("answered without the signers of a history page run");
  }
  return {
    entries,
    signerBundles: run.signerBundles.map((bundle) =>
      bundle === "" ? null : bundle,
    ),
  };
}

/** What an accepted run adds to the history index, if the walk keeps one. */
function readIndex(
  walk: Walk,
  step: IndexStep | undefined,
): AppendedPrincipalHistoryIndex | null {
  if (walk.state.status !== "accepting" || !walk.state.index) {
    return null;
  }
  if (!step) {
    return fault("answered without the history index of an accepted run");
  }
  return {
    frontier: step.frontier.map((level) =>
      level.byteLength === 0 ? null : digestHex(level),
    ),
    rootHash: step.root === undefined ? null : digestHex(step.root),
    nodes: indexNodes(step.nodes),
  };
}

/**
 * Holds an accepted or held-back run to its signatures: one for each of its
 * states, each under a key the caller gave. An answer that names any other
 * is a fault.
 */
function requireRunSignatures(
  obligations: readonly SignatureObligation[],
  states: number,
  keys: readonly Uint8Array[],
): void {
  const everyStateIsSigned =
    obligations.length === states &&
    obligations.every(
      ({ signature, publicKey }) =>
        signature.byteLength > 0 &&
        keys.some((key) => areTheSameBytes(key, publicKey)),
    );
  if (!everyStateIsSigned) {
    fault("answered for a history page run without its signatures");
  }
}

/**
 * What the answer for one run says of the walk. Throws a refusal of an entry
 * or a link, which is the page's.
 */
function runEvent(
  walk: Walk,
  response: Response,
  given: readonly StreamedPolicyEntry[],
  keys: readonly Uint8Array[],
  more: boolean,
): PageRunEvent {
  const { outcome, obligations } = response;
  switch (outcome.case) {
    case "refusal":
      throw keyingRefusalToError(outcome.value);
    case "unsigned": {
      const { refusal, run } = outcome.value;
      if (obligations.length > 0 || !refusal) {
        return fault(
          "held back an unsigned history page run it named signatures of",
        );
      }
      readRun(walk, given, run);
      return { type: "unsigned", refusal };
    }
    case "afterSignatures": {
      const { refusal, run } = outcome.value;
      if (!refusal) {
        return fault("held back a history page run with no refusal");
      }
      requireRunSignatures(obligations, given.length, keys);
      readRun(walk, given, run);
      return { type: "refusedAfterSignatures", refusal, obligations };
    }
    case "pending":
    case "value": {
      // A page's last run is answered as the page, and no other is.
      if ((outcome.case === "pending") !== more) {
        return fault("answered a history page run as another run of its page");
      }
      requireRunSignatures(obligations, given.length, keys);
      const index = readIndex(walk, outcome.value.index);
      return {
        type: "accepted",
        ...readRun(walk, given, outcome.value.run),
        obligations,
        index,
      };
    }
    default:
      return fault("left a history page run without an answer");
  }
}

/** What every inline run of a page crosses with. */
interface PageEvidence {
  readonly principalType: unknown;
  readonly principalId: unknown;
  readonly signers: unknown;
  readonly externalAuthority: unknown;
  readonly references: unknown;
  readonly checkpoint: unknown;
}

function runArtifact(
  evidence: PageEvidence,
  walk: Walk,
  entries: unknown,
  room: number,
) {
  return artifactIfItFits(
    {
      ...evidence,
      previous:
        walk.previous.status === "inline"
          ? walk.previous.crossed.crossed
          : null,
      latestAuthority: pick(walk.latestAuthority, HEAD_FIELDS),
      entries,
      // A page already refused has no index to append to.
      ...(walk.state.status === "accepting" && walk.state.index
        ? { indexFrontier: walk.state.index.frontier }
        : {}),
    },
    room,
  );
}

/** Leading consecutive entries starting at `cursor` that fit one inline run. */
function nextInlineRun(
  evidence: PageEvidence,
  walk: Walk,
  rawEntries: readonly PrincipalPolicyStateChainEntry[],
  cursor: number,
  room: number,
) {
  const maxEntries = Math.min(
    rawEntries.length - cursor,
    PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  );
  const crossed: StreamedPolicyEntry[] = [];
  for (let offset = 0; offset < maxEntries; offset += 1) {
    const raw = rawEntries[cursor + offset];
    if (raw === undefined) break;
    const one = crossEntry(raw);
    if (!one) break;
    crossed.push({ ...one, detached: false });
  }
  if (crossed.length === 0) return null;
  for (let count = crossed.length; count >= 1; count = Math.ceil(count / 2)) {
    const given = crossed.slice(0, count);
    const artifact = runArtifact(
      evidence,
      walk,
      given.map(({ crossed: entry }) => entry),
      room,
    );
    if (artifact) return { artifact, given };
    if (count === 1) break;
  }
  return null;
}

/** What a walk that reached the page's end found. */
function walkedPage(walk: Walk): WalkedHistoryPage {
  const { state } = walk;
  if (state.status !== "accepting") return state;
  const last = state.entries.at(-1);
  if (!last) {
    return fault("accepted a history page that holds no entry");
  }
  return {
    status: "accepted",
    obligations: state.obligations,
    page: {
      entries: [...state.entries],
      last,
      latestAuthority: walk.latestAuthority,
      signerBundles: state.signerBundles,
      index: state.index,
    },
  };
}

/** What `walkHistoryPageInCore` reads: allows raw principal scope from untrusted chains. */
type WalkHistoryPageInput = Omit<
  PrincipalHistoryPageInput,
  "principalType" | "principalId"
> & {
  readonly principalType: unknown;
  readonly principalId: unknown;
};

function stepPageEntries(
  evidence: PageEvidence,
  detachedEvidence: DetachedPageEvidence,
  walk: Walk,
  rawEntries: readonly PrincipalPolicyStateChainEntry[],
  available: number,
  publicKeys: Uint8Array[],
): void {
  const cachedAuthority: { value: unknown; ready: boolean } = {
    value: undefined,
    ready: false,
  };
  let cursor = 0;
  while (cursor < rawEntries.length) {
    const canTryInline =
      available > 0 && walk.previous.status !== "detached_only";
    const inline = canTryInline
      ? nextInlineRun(evidence, walk, rawEntries, cursor, available)
      : null;
    if (inline) {
      const nextCursor = cursor + inline.given.length;
      const more = nextCursor < rawEntries.length;
      const response = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
        page: inline.artifact,
        signerPublicKeys: publicKeys,
        more,
      });
      const event = runEvent(walk, response, inline.given, publicKeys, more);
      walk.state = pageWalkTransition(walk.state, event);
      const lastRaw = rawEntries[nextCursor - 1];
      const lastCrossed = inline.given.at(-1);
      if (lastRaw !== undefined && lastCrossed !== undefined) {
        walk.previous = {
          status: "inline",
          raw: lastRaw,
          crossed: lastCrossed,
        };
      }
      cursor = nextCursor;
      continue;
    }
    const rawEntry = rawEntries[cursor];
    const more = cursor + 1 < rawEntries.length;
    const detached = prepareDetachedPageRun({
      evidence: detachedEvidence,
      previous: walk.previous,
      rawEntry,
      nextRaw: rawEntries[cursor + 1],
      latestAuthority: walk.latestAuthority,
      walkState: walk.state,
      cachedAuthority,
    });
    const response = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
      page: detached.artifact,
      signerPublicKeys: detached.protoKeys,
      more,
    });
    const event = runEvent(walk, response, [detached.given], publicKeys, more);
    walk.state = pageWalkTransition(walk.state, event);
    walk.previous = toWalkPrevious(rawEntry);
    cursor += 1;
  }
}

/**
 * Walks a history page inside `@tearleads/core` in as few runs as carry it,
 * streaming oversized entries, diffs, authorities, and signer keys through
 * `StepPrincipalPolicy` when needed.
 *
 * Throws the refusal of an entry, a link, the signer keys, or the external
 * authority. Any other refusal is returned beside the page, for its caller
 * to give in its place.
 */
export function walkHistoryPageInCore(
  input: WalkHistoryPageInput,
  room: number,
): WalkedHistoryPage {
  const { page } = input;
  const { signers, publicKeys } = crossSigners(page.signerPublicKeys);
  const keyBytes = publicKeys.reduce((bytes, key) => bytes + key.byteLength, 0);
  const available = Math.min(room, MAX_KEYING_ARTIFACT_JSON_LENGTH) - keyBytes;
  const references = input.references.map((head) => pick(head, HEAD_FIELDS));
  const checkpoint = pick(input.checkpoint, CHECKPOINT_FIELDS);
  const evidence: PageEvidence = {
    principalType: input.principalType,
    principalId: input.principalId,
    signers,
    externalAuthority: pickAuthority(page.externalAuthority),
    references,
    checkpoint,
  };
  const detachedEvidence: DetachedPageEvidence = {
    principalType: input.principalType,
    principalId: input.principalId,
    signers,
    references,
    checkpoint,
    rawSignerPublicKeys: page.signerPublicKeys,
    rawExternalAuthority: page.externalAuthority,
    allQuerySigners: Array.isArray(page.entries)
      ? collectPageSigners(page.entries)
      : [],
    inlinePublicKeys: publicKeys,
    inlineKeyBytes: keyBytes,
    forceDetachedKeys: !(available > 0),
  };
  const walk: Walk = {
    previous: toWalkPrevious(input.previous),
    latestAuthority: input.latestAuthority,
    state: startPageWalk(
      input.indexFrontier === undefined
        ? null
        : { frontier: input.indexFrontier, rootHash: null, nodes: [] },
    ),
  };
  if (!Array.isArray(page.entries)) {
    return refuseNonArrayPageEntries({
      evidence: detachedEvidence,
      inlineArtifact:
        available > 0
          ? runArtifact(evidence, walk, page.entries, available)
          : null,
      latestAuthority: walk.latestAuthority,
      entries: page.entries,
    });
  }
  stepPageEntries(
    evidence,
    detachedEvidence,
    walk,
    page.entries,
    available,
    publicKeys,
  );
  return walkedPage(walk);
}
