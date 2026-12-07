import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import { ordered } from "../../principalState/principalCollectionKeying";
import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { keyingRefusalToError, throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  CHECKPOINT_FIELDS,
  type CrossedPolicyEntry,
  crossEntry,
  crossSigners,
  HEAD_FIELDS,
  pickAuthority,
} from "../principalPolicy/principalPolicyCrossing";
import { pick } from "../principalPolicy/principalPolicyStateCrossing";
import type { NormalizedPrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";
import type { PrincipalHistoryIndexNode } from "./principalPolicyHistoryIndex";
import type {
  PrincipalHistoryPageInput,
  VerifiedPrincipalHistoryPage,
} from "./principalPolicyHistoryPageTypes";

/*
 * How a history page crosses into `@tearleads/core`: in runs of its entries,
 * each with what the verifier holds behind it. A page that fits one request
 * is one run. The core keeps nothing between runs: what a run was answered
 * with is what the next one is given.
 *
 * The TypeScript verified a page in a fixed order: every entry and link,
 * then that each state's signature can be checked, then the signatures, then
 * the local checkpoint. A page in several runs is refused in that order too:
 * a run's refusal that comes behind another run's entries is held until
 * every run has been walked.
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
      readonly obligations: SignatureObligation[];
    }
  | {
      /** A state's signature cannot be checked: no signature is. */
      readonly status: "unsigned";
      readonly refusal: KeyingRefusal;
    }
  | {
      /** Refused behind the signatures, which are checked first. */
      readonly status: "afterSignatures";
      readonly refusal: KeyingRefusal;
      readonly obligations: SignatureObligation[];
    };

/** A refusal the walk holds back until every run has been walked. */
type HeldBack =
  | { readonly status: "unsigned"; readonly refusal: KeyingRefusal }
  | { readonly status: "afterSignatures"; readonly refusal: KeyingRefusal };

/**
 * What a walk holds back once a run is refused with `next`. The first
 * refusal of a kind stands, and a state that cannot be checked comes ahead
 * of anything reached behind the signatures.
 */
function holdBack(held: HeldBack | undefined, next: HeldBack): HeldBack {
  if (!held) return next;
  return held.status === "afterSignatures" && next.status === "unsigned"
    ? next
    : held;
}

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

/** What the walk of a page has reached: the verifier's state behind it. */
interface Walk {
  previous: CrossedPolicyEntry | null;
  latestAuthority: PrincipalStateExternalAuthority | null;
  frontier: readonly (string | null)[] | undefined;
  rootHash: string | null;
  readonly entries: NormalizedPrincipalPolicyStateChainEntry[];
  readonly signerBundles: (string | null)[];
  readonly nodes: Map<string, PrincipalHistoryIndexNode>;
  readonly obligations: SignatureObligation[];
  /** Set once a run is refused: the page is, and it has no index. */
  held: HeldBack | undefined;
}

/** Takes in the entries of a run the core walked. */
function admitRun(
  walk: Walk,
  given: readonly CrossedPolicyEntry[],
  run: Run | undefined,
): void {
  if (!run || run.entries.length !== given.length) {
    fault("answered for a history page run it was not given");
  }
  const normalized = given.map((entry, index) => {
    const order = run.entries[index];
    if (!order || !entry.state) {
      return fault("lost a history page entry");
    }
    return {
      state: entry.state,
      projection: ordered(entry.projection, order.projection),
      grants: ordered(entry.grants, order.grants),
    };
  });
  if (run.latestAuthorityEntry !== undefined) {
    const cited = normalized[run.latestAuthorityEntry]?.state.externalAuthority;
    if (!cited) {
      fault("named an external authority citation no entry holds");
    }
    walk.latestAuthority = cited;
  }
  if (run.signerBundles.length !== given.length) {
    fault("answered without the signers of a history page run");
  }
  walk.entries.push(...normalized);
  walk.signerBundles.push(
    ...run.signerBundles.map((bundle) => (bundle === "" ? null : bundle)),
  );
  walk.previous = given.at(-1) ?? walk.previous;
}

/** Holds a run's refusal back. A refused page has no index to append to. */
function hold(walk: Walk, next: HeldBack): void {
  walk.held = holdBack(walk.held, next);
  walk.frontier = undefined;
}

/** Takes in what an accepted run adds to the history index. */
function admitIndex(walk: Walk, step: IndexStep | undefined): void {
  if (walk.frontier === undefined) {
    return;
  }
  if (!step) {
    fault("answered without the history index of an accepted run");
  }
  walk.frontier = step.frontier.map((level) =>
    level.byteLength === 0 ? null : digestHex(level),
  );
  for (const node of indexNodes(step.nodes)) {
    if (!walk.nodes.has(node.hash)) walk.nodes.set(node.hash, node);
  }
  walk.rootHash = step.root === undefined ? null : digestHex(step.root);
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

/** Reads the answer for one run into the walk. Throws a refusal of structure. */
function settleRun(
  walk: Walk,
  response: Response,
  given: readonly CrossedPolicyEntry[],
  keys: readonly Uint8Array[],
  more: boolean,
): void {
  const { outcome, obligations } = response;
  switch (outcome.case) {
    case "refusal":
      throw keyingRefusalToError(outcome.value);
    case "unsigned":
      if (obligations.length > 0 || !outcome.value.refusal) {
        fault("held back an unsigned history page run it named signatures of");
      }
      hold(walk, { status: "unsigned", refusal: outcome.value.refusal });
      admitRun(walk, given, outcome.value.run);
      return;
    case "afterSignatures":
      if (!outcome.value.refusal) {
        fault("held back a history page run with no refusal");
      }
      requireRunSignatures(obligations, given.length, keys);
      walk.obligations.push(...obligations);
      hold(walk, {
        status: "afterSignatures",
        refusal: outcome.value.refusal,
      });
      admitRun(walk, given, outcome.value.run);
      return;
    case "pending":
    case "value":
      // A page's last run is answered as the page, and no other is.
      if ((outcome.case === "pending") !== more) {
        fault("answered a history page run as another run of its page");
      }
      requireRunSignatures(obligations, given.length, keys);
      walk.obligations.push(...obligations);
      admitRun(walk, given, outcome.value.run);
      admitIndex(walk, outcome.value.index);
      return;
    default:
      fault("left a history page run without an answer");
  }
}

/** What every run of a page crosses with. */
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
      previous: walk.previous?.crossed ?? null,
      latestAuthority: pick(walk.latestAuthority, HEAD_FIELDS),
      entries,
      ...(walk.frontier === undefined ? {} : { indexFrontier: walk.frontier }),
    },
    room,
  );
}

/** The most leading entries of `rest` that fit one request, as they cross. */
function nextRun(
  evidence: PageEvidence,
  walk: Walk,
  rest: readonly CrossedPolicyEntry[],
  room: number,
) {
  for (let count = rest.length; count >= 1; count = Math.ceil(count / 2)) {
    const given = rest.slice(0, count);
    const artifact = runArtifact(
      evidence,
      walk,
      given.map(({ crossed }) => crossed),
      room,
    );
    if (artifact) return { artifact, given };
    if (count === 1) break;
  }
  return null;
}

/** The entries of a page as they cross, or null if one must not cross. */
function crossEntries(entries: unknown): CrossedPolicyEntry[] | null {
  if (!Array.isArray(entries)) return [];
  const crossed: CrossedPolicyEntry[] = [];
  for (const entry of entries) {
    const one = crossEntry(entry);
    if (!one) return null;
    crossed.push(one);
  }
  return crossed;
}

/**
 * Entries that are no array cross as they are, for the core to refuse where
 * it reads them; null if they do not fit a request.
 */
function refuseEntries(
  evidence: PageEvidence,
  walk: Walk,
  entries: unknown,
  publicKeys: Uint8Array[],
  available: number,
): null {
  const artifact = runArtifact(evidence, walk, entries, available);
  if (!artifact) return null;
  const { outcome } = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
    page: artifact,
    signerPublicKeys: publicKeys,
    more: false,
  });
  return outcome.case === "refusal"
    ? throwCoreRefusal(outcome.value)
    : fault("walked a history page whose entries are no array");
}

/** What a walk that reached the page's end found. */
function walkedPage(walk: Walk, indexed: boolean): WalkedHistoryPage {
  if (walk.held?.status === "unsigned") return walk.held;
  if (walk.held) return { ...walk.held, obligations: walk.obligations };
  const last = walk.entries.at(-1);
  if (!last) {
    return fault("accepted a history page that holds no entry");
  }
  return {
    status: "accepted",
    obligations: walk.obligations,
    page: {
      entries: walk.entries,
      last,
      latestAuthority: walk.latestAuthority,
      signerBundles: walk.signerBundles,
      index:
        indexed && walk.frontier !== undefined
          ? {
              frontier: walk.frontier,
              rootHash: walk.rootHash,
              nodes: [...walk.nodes.values()],
            }
          : null,
    },
  };
}

/**
 * The page, walked by the core in as few runs as carry it, or null if it
 * cannot cross: one of its states is longer than a state may be, or an
 * entry does not fit a request with the entry before it. Its caller then
 * verifies it as principalPolicyHistoryPageOversized.ts says.
 *
 * Throws the refusal of an entry, a link, the signer keys, or the external
 * authority. Any other refusal is returned beside the page, for its caller
 * to give in its place.
 */
export function walkHistoryPageInCore(
  input: PrincipalHistoryPageInput,
  room: number,
): WalkedHistoryPage | null {
  const { page } = input;
  const entries = crossEntries(page.entries);
  const previous = input.previous ? crossEntry(input.previous) : null;
  if (!entries || (input.previous && !previous)) return null;
  const { signers, publicKeys } = crossSigners(page.signerPublicKeys);
  const keyBytes = publicKeys.reduce((bytes, key) => bytes + key.byteLength, 0);
  // What a run's artifact may be: no request carries more than one may, and
  // the keys beside it count. Keys that leave no room do not cross.
  const available = Math.min(room, MAX_KEYING_ARTIFACT_JSON_LENGTH) - keyBytes;
  if (!(available > 0)) return null;
  const evidence: PageEvidence = {
    principalType: input.principalType,
    principalId: input.principalId,
    signers,
    externalAuthority: pickAuthority(page.externalAuthority),
    references: input.references.map((head) => pick(head, HEAD_FIELDS)),
    checkpoint: pick(input.checkpoint, CHECKPOINT_FIELDS),
  };
  const walk: Walk = {
    previous,
    latestAuthority: input.latestAuthority,
    frontier: input.indexFrontier,
    rootHash: null,
    entries: [],
    signerBundles: [],
    nodes: new Map(),
    obligations: [],
    held: undefined,
  };
  if (!Array.isArray(page.entries)) {
    return refuseEntries(evidence, walk, page.entries, publicKeys, available);
  }
  let rest: readonly CrossedPolicyEntry[] = entries;
  while (rest.length > 0) {
    const run = nextRun(evidence, walk, rest, available);
    if (!run) return null;
    rest = rest.slice(run.given.length);
    const more = rest.length > 0;
    const response = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
      page: run.artifact,
      signerPublicKeys: publicKeys,
      more,
    });
    settleRun(walk, response, run.given, publicKeys, more);
  }
  return walkedPage(walk, input.indexFrontier !== undefined);
}
