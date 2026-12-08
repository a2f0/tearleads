import {
  type AskedPolicySignature,
  publicKeyOf,
  type VectorSignerKey,
  withPolicySignaturesSaidTo,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import type {
  PrincipalPolicyHistoryInput,
  PrincipalPolicyHistoryPage,
  PrincipalPolicyHistoryVerifier,
} from "./principalPolicyHistoryTypes";

/*
 * What the principal history vector tests share: how a vector spells a
 * history verifier's input and pages, and how what the verifier answers is
 * written into a vector's line.
 *
 * A vector appends its pages, in order, to one verifier. Its answer is what
 * each append returned and what the verifier then says of itself, or the
 * refusal of the first page refused. As in the policy chain vectors, no
 * signature is real: an answer is recorded with every signature said to
 * verify and (signatureRefused) with every one said not to.
 */

/** A history page as a vector spells it. */
export interface VectorPage {
  readonly entries: unknown;
  readonly signerPublicKeys: readonly VectorSignerKey[];
  readonly externalAuthority?: unknown;
}

/** The arguments of a history vector. */
export interface HistoryVectorArgs {
  readonly input: {
    readonly principalId: string;
    readonly principalType: string;
    readonly localCheckpoint?: unknown;
    readonly retainedReferences?: unknown;
  };
  readonly pages: readonly VectorPage[];
}

/** Makes the verifier a vector's pages are appended to. */
export type MakeHistoryVerifier = (
  input: PrincipalPolicyHistoryInput,
) => PrincipalPolicyHistoryVerifier;

function pageOf(page: VectorPage): PrincipalPolicyHistoryPage {
  // A vector's values are of any type: the verifier is what judges them.
  const given = {
    entries: page.entries,
    signerPublicKeys: page.signerPublicKeys.map((key) => ({
      userId: key.userId,
      signingKeyFingerprint: key.signingKeyFingerprint,
      signingPublicKey: publicKeyOf(key),
    })),
    ...(page.externalAuthority === undefined
      ? {}
      : { externalAuthority: page.externalAuthority }),
  };
  return given as never;
}

async function appendAll(
  verifier: PrincipalPolicyHistoryVerifier,
  pages: readonly VectorPage[],
) {
  const appended = [];
  for (const page of pages) {
    const result = await verifier.append(pageOf(page));
    if (!result.ok) throw result.error;
    appended.push(result.value);
  }
  return appended;
}

/** The head of the state a verifier accepted last. */
function lastHead(pages: readonly VectorPage[]) {
  const entries = pages.at(-1)?.entries;
  const entry: unknown = Array.isArray(entries) ? entries.at(-1) : undefined;
  const { state } = entry as { state: Record<string, unknown> };
  const {
    principalType,
    principalId,
    version,
    keyEpoch,
    stateHash,
    keyFingerprint,
  } = state;
  return {
    principalType,
    principalId,
    version,
    keyEpoch,
    stateHash,
    keyFingerprint,
  } as Parameters<PrincipalPolicyHistoryVerifier["finish"]>[0];
}

/**
 * The signers of the states the pages hold, as a verifier with no checkpoint
 * and no references reports them once it has accepted every page.
 */
async function acceptedSigners(
  make: MakeHistoryVerifier,
  { input, pages }: HistoryVectorArgs,
) {
  const { value } = await withPolicySignaturesSaidTo(true, async () => {
    const verifier = make({
      principalId: input.principalId,
      principalType: input.principalType,
    } as PrincipalPolicyHistoryInput);
    await appendAll(verifier, pages);
    const finished = verifier.finish(lastHead(pages));
    if (!finished.ok) throw finished.error;
    return finished.value.signers;
  });
  return value;
}

/** What a verifier answered for a vector's pages, as its line records it. */
export async function appendHistoryPages(
  make: MakeHistoryVerifier,
  signaturesVerify: boolean,
  args: HistoryVectorArgs,
) {
  const run = async () => {
    const verifier = make(args.input as PrincipalPolicyHistoryInput);
    const appended = await appendAll(verifier, args.pages);
    return {
      appended,
      authority: verifier.getExternalAuthorityReference(),
      latest: verifier.getLatestAcceptedProjection(),
    };
  };
  const { value, asked } = await withPolicySignaturesSaidTo(
    signaturesVerify,
    run,
  );
  const signers = await acceptedSigners(make, args);
  const answer: typeof value & {
    signers: typeof signers;
    asked: AskedPolicySignature[];
  } = { ...value, signers, asked };
  return answer;
}

/** The arguments of a history reference vector. */
export interface HistoryReferenceVectorArgs extends HistoryVectorArgs {
  readonly references: unknown;
  readonly checkpointReference?: unknown;
}

/** The history a verifier issues once it has accepted a vector's pages. */
export async function finishedHistory(
  make: MakeHistoryVerifier,
  { input, pages }: HistoryVectorArgs,
) {
  const { value } = await withPolicySignaturesSaidTo(true, async () => {
    const verifier = make(input as PrincipalPolicyHistoryInput);
    const appended = await appendAll(verifier, pages);
    const finished = verifier.finish(lastHead(pages));
    if (!finished.ok) throw finished.error;
    return { history: finished.value, appended };
  });
  return value;
}

/** A verified history as a vector records it: what it retains. */
export function recordedHistory(history: {
  readonly indexRootHash: string;
  readonly retainedEntries: readonly {
    readonly state: { readonly stateHash: string };
    readonly projection: readonly unknown[];
    readonly grants: readonly unknown[];
  }[];
}) {
  return {
    indexRootHash: history.indexRootHash,
    retained: history.retainedEntries.map((entry) => ({
      stateHash: entry.state.stateHash,
      projection: entry.projection,
      grants: entry.grants,
    })),
  };
}
