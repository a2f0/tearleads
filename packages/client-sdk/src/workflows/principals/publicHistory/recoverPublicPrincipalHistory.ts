import {
  createPrincipalPolicyHistoryVerifier,
  KeyingVerificationError,
  type PrincipalPolicyHistoryReferenceProof,
  serializeKeyingCanonicalJson,
  verifyPrincipalPolicyHistoryReferences,
} from "@tearleads/crypto";
import {
  isPrincipalPolicySnapshotPage,
  type PrincipalPolicySnapshotPage,
  type PrincipalStateResponse,
} from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import type { PrincipalHistoryPrefix } from "../../../data/persistence/principalHistory/principalHistoryPrefixPersistence";
import { PrincipalHistoryRepository } from "../../../data/persistence/principalHistory/principalHistoryRepository";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { principalHeadMatchesReference } from "../../../data/principalContracts/organizationAuthorityDescriptor";
import { publishAuthenticatedSigners } from "../../../data/principalContracts/principalIdentityCommitments";
import { ownPrincipalHistoryProtection } from "../../../data/principals/principalHistoryProtection";
import { currentSqlTableEpoch } from "../../../data/sqlite/readCache/execSqlTableReadCache";
import { PrincipalPolicyHistoryReadError } from "../historyRecovery/principalHistoryRecoveryTypes";
import {
  type HeldHeadState,
  initialHeldHeadState,
  transitionHeldHeadState,
} from "./heldHeadStateMachine";
import {
  PublicHistoryAuthorityUnavailableError,
  publicHistoryAuthorityJson,
} from "./publicPrincipalHistoryAuthority";
import {
  appendPublicPrincipalHistoryPage,
  PublicPrincipalHistoryPrefixDisconnectedError,
} from "./publicPrincipalHistoryPage";
import {
  publishPublicPrincipalHistoryPrefix,
  restorePublicPrincipalHistoryProgress,
} from "./publicPrincipalHistoryProgress";
import type {
  PublicPrincipalHistoryOptions,
  PublicPrincipalHistoryProgress,
  RecoveredPublicPrincipalHistory,
} from "./publicPrincipalHistoryTypes";

/** The attempt's held-head machine; written only through its transition. */
interface HeldHeadCell {
  state: HeldHeadState;
}

function assertPage(
  input: PublicPrincipalHistoryOptions,
  page: PrincipalPolicySnapshotPage,
  after: number,
): void {
  if (
    !isPrincipalPolicySnapshotPage(page) ||
    !principalHeadMatchesReference(page.currentState, input.source.head) ||
    page.historyPage.afterVersion !== after
  )
    throw new KeyingVerificationError(
      "object_mismatch",
      "Public history page does not match its requested head and cursor",
    );
  const through = after + page.previousStates.length;
  if (
    page.previousStates.some(
      ({ state }, index) => state.version !== after + index + 1,
    ) ||
    through >= input.source.head.version ||
    (page.historyPage.nextAfterVersion === null
      ? through !== input.source.head.version - 1
      : through <= after || page.historyPage.nextAfterVersion !== through)
  )
    throw new KeyingVerificationError(
      "invalid_shape",
      "Public history page has a gap or invalid continuation",
    );
}

/**
 * A held copy of the head replaces only its download; the final page appends
 * and checks it exactly as a served state.
 */
async function loadHeldHead(
  input: PublicPrincipalHistoryOptions,
  held: HeldHeadCell,
): Promise<PrincipalStateResponse | undefined> {
  const knownCurrentState =
    held.state.status === "eligible"
      ? ((await new PrincipalPolicyBundleRepository(
          input.execSql,
        ).loadHeldPrincipalState(input.source.head)) ?? undefined)
      : undefined;
  held.state = transitionHeldHeadState(held.state, {
    type: knownCurrentState ? "heldLoaded" : "heldMissing",
  });
  return knownCurrentState;
}

async function loadHeldPages(
  input: PublicPrincipalHistoryOptions,
  afterVersion: number,
  held: HeldHeadCell,
): Promise<readonly PrincipalPolicySnapshotPage[] | null> {
  if (held.state.status !== "eligible") return null;
  const pages = await new PrincipalPolicyBundleRepository(
    input.execSql,
  ).loadHeldPrincipalHistoryPages(input.source.head, afterVersion);
  if (pages) {
    held.state = transitionHeldHeadState(held.state, { type: "heldLoaded" });
  }
  return pages;
}

async function applyPublicPage(
  input: PublicPrincipalHistoryOptions,
  progress: PublicPrincipalHistoryProgress,
  page: PrincipalPolicySnapshotPage,
  current: () => boolean,
): Promise<PublicPrincipalHistoryProgress> {
  assertProjectionVerificationCurrent(current);
  assertPage(input, page, progress.afterVersion);
  if (progress.completedHead)
    throw new KeyingVerificationError(
      "invalid_shape",
      "Completed public history returned additional entries",
    );
  return appendPublicPrincipalHistoryPage(input, progress, page);
}

async function readServedPublicPages(
  input: PublicPrincipalHistoryOptions,
  initial: PublicPrincipalHistoryProgress,
  held: HeldHeadCell,
  current: () => boolean,
) {
  let progress = initial;
  let lastPage: PrincipalPolicySnapshotPage | undefined;
  const knownCurrentState = await loadHeldHead(input, held);
  for await (const result of input.historyReader.getProjectionPolicyHistoryPages(
    input.source,
    {
      afterVersion: progress.afterVersion,
      knownCurrentState,
      signal: input.signal,
      stillCurrent: input.stillCurrent,
    },
  )) {
    assertProjectionVerificationCurrent(current);
    if (!result.ok) throw new PrincipalPolicyHistoryReadError(result);
    progress = await applyPublicPage(input, progress, result.data, current);
    lastPage = result.data;
  }
  return { progress, lastPage };
}

async function readHeldPublicPages(
  input: PublicPrincipalHistoryOptions,
  initial: PublicPrincipalHistoryProgress,
  heldPages: readonly PrincipalPolicySnapshotPage[],
  current: () => boolean,
) {
  let progress = initial;
  let lastPage: PrincipalPolicySnapshotPage | undefined;
  for (const page of heldPages) {
    progress = await applyPublicPage(input, progress, page, current);
    lastPage = page;
  }
  return { progress, lastPage };
}

async function readPublicPages(
  input: PublicPrincipalHistoryOptions,
  initial: PublicPrincipalHistoryProgress,
  held: HeldHeadCell,
) {
  const current = () => !input.signal?.aborted && input.stillCurrent();
  // Completed progress already verified every signed entry through the cited
  // head; a read pinned to that head could only repeat it or refuse.
  if (input.offline || initial.completedHead) {
    return { progress: initial, lastPage: undefined };
  }
  const heldPages = await loadHeldPages(input, initial.afterVersion, held);
  const { progress, lastPage } = heldPages
    ? await readHeldPublicPages(input, initial, heldPages, current)
    : await readServedPublicPages(input, initial, held, current);
  if (lastPage?.historyPage.nextAfterVersion !== null)
    throw new KeyingVerificationError(
      "missing_dependency",
      "Public history transport did not complete",
    );
  return { progress, lastPage };
}

function finishPublicProgress(progress: PublicPrincipalHistoryProgress) {
  if (!progress.completedHead)
    throw new KeyingVerificationError(
      "missing_dependency",
      "Completed public history is unavailable",
    );
  const finished = progress.verifier.finish(progress.completedHead);
  if (!finished.ok) throw finished.error;
  return finished.value;
}

/** The last page's current state must extend the same verified history. */
async function verifyLastPageCurrent(
  history: ReturnType<typeof finishPublicProgress>,
  proof: PrincipalPolicyHistoryReferenceProof,
  lastPage: Awaited<ReturnType<typeof readPublicPages>>["lastPage"],
): Promise<void> {
  if (!lastPage) return;
  const currentProof = {
    ...proof,
    entry: {
      state: lastPage.currentState,
      projection: lastPage.currentProjection,
      grants: lastPage.currentGrants,
    },
  };
  const checked = await verifyPrincipalPolicyHistoryReferences({
    history,
    references: [currentProof],
  });
  if (!checked.ok) throw checked.error;
}

// A signed cached candidate need not belong to this requested chain. Only
// reused progress permits one replay; a fresh disconnected chain fails.
function replaysReusedProgress(
  mayReplay: boolean,
  initial: { readonly afterVersion: number },
): boolean {
  return mayReplay && initial.afterVersion > 0;
}

function shouldPublishPublicPrefix(
  input: PublicPrincipalHistoryOptions,
  progress: PublicPrincipalHistoryProgress,
  history: ReturnType<typeof finishPublicProgress>,
  lastPage: Awaited<ReturnType<typeof readPublicPages>>["lastPage"],
  rejectedPrefix: PrincipalHistoryPrefix | null,
): boolean {
  if (input.offline) return false;
  const cached = progress.cachedPrefix;
  if (lastPage || progress.saved || rejectedPrefix || !cached) return true;
  if (
    currentSqlTableEpoch(input.execSql, "principal_history_prefixes") !==
    progress.cachedPrefixEpoch
  )
    return true;
  if (cached.version > history.currentEntry.state.version) return false;
  return !(
    cached.version === history.currentEntry.state.version &&
    progress.cachedPrefixRootHash === history.indexRootHash &&
    cached.organizationId === input.organizationId &&
    cached.currentJson ===
      publicHistoryAuthorityJson(progress.authorityReference)
  );
}

async function recoverAttempt(
  input: PublicPrincipalHistoryOptions,
  allowReuse: boolean,
  rejectedPrefix: PrincipalHistoryPrefix | null,
  held: HeldHeadCell,
): Promise<RecoveredPublicPrincipalHistory> {
  const current = () => !input.signal?.aborted && input.stillCurrent();
  assertProjectionVerificationCurrent(current);
  const mayReplay = allowReuse && !input.offline;
  const initial = await restorePublicPrincipalHistoryProgress(
    input,
    allowReuse,
  );
  let pages: Awaited<ReturnType<typeof readPublicPages>>;
  try {
    pages = await readPublicPages(input, initial, held);
  } catch (error) {
    if (!(error instanceof PublicPrincipalHistoryPrefixDisconnectedError))
      throw error;
    if (replaysReusedProgress(mayReplay, initial))
      return recover(input, false, initial.cachedPrefix);
    throw error.verificationError;
  }
  const { progress, lastPage } = pages;
  const history = finishPublicProgress(progress);
  let proof: PrincipalPolicyHistoryReferenceProof;
  try {
    proof = await new PrincipalHistoryRepository(
      input.execSql,
    ).loadPrincipalHistoryReference({
      scopeId: progress.scopeId,
      history,
      version: input.source.head.version,
    });
    const selected = await verifyPrincipalPolicyHistoryReferences({
      history,
      references: [proof],
    });
    if (!selected.ok) throw selected.error;
  } catch (error) {
    if (error instanceof KeyingVerificationError && mayReplay)
      return recover(input, false, initial.cachedPrefix);
    throw error;
  }
  // Public prefixes memoize signatures; they are not admitted trust pins. A
  // rejected projection may have left a valid but unrelated signed candidate.
  // Rebuild the requested chain once online; callers still check durable pins
  // and object authority before accepting it. Never reuse a mismatch offline.
  if (!principalHeadMatchesReference(proof.entry.state, input.source.head)) {
    if (mayReplay) return recover(input, false, initial.cachedPrefix);
    throw new KeyingVerificationError(
      "object_mismatch",
      "Public history source differs from the verified prefix",
    );
  }
  await verifyLastPageCurrent(history, proof, lastPage);
  // The chain now reaches its source head: pin the signers it accepted.
  await publishAuthenticatedSigners(
    history.signers,
    input.resolveTrustedUserIdentity,
    () => assertProjectionVerificationCurrent(current),
  );
  assertProjectionVerificationCurrent(current);
  if (
    shouldPublishPublicPrefix(
      input,
      progress,
      history,
      lastPage,
      rejectedPrefix,
    )
  )
    await publishPublicPrincipalHistoryPrefix(
      input,
      progress,
      history,
      rejectedPrefix,
    );
  assertProjectionVerificationCurrent(current);
  return { scopeId: progress.scopeId, history };
}

async function recover(
  input: PublicPrincipalHistoryOptions,
  allowReuse = true,
  rejectedPrefix: PrincipalHistoryPrefix | null = null,
  useHeldState = true,
): Promise<RecoveredPublicPrincipalHistory> {
  // A replay distrusts local material, so it reads the served head as well.
  const held: HeldHeadCell = {
    state: initialHeldHeadState(useHeldState && allowReuse),
  };
  try {
    return await recoverAttempt(input, allowReuse, rejectedPrefix, held);
  } catch (error) {
    // A held head copy only saves its download; one the verifier rejects must
    // not block recovery, so read the served copy once instead.
    if (
      held.state.status === "heldSent" &&
      error instanceof KeyingVerificationError
    )
      return recover(input, allowReuse, rejectedPrefix, false);
    if (!(error instanceof PublicHistoryAuthorityUnavailableError)) throw error;
    if (allowReuse && !input.offline)
      return recoverAttempt(input, false, error.rejectedPrefix, {
        state: initialHeldHeadState(false),
      });
    throw error.verificationError;
  }
}

/** Private-key-backed public history recovery; never admits a current policy pin. */
export async function recoverPublicPrincipalHistory(
  options: PublicPrincipalHistoryOptions,
): Promise<RecoveredPublicPrincipalHistory> {
  if (
    !options.organizationId ||
    (options.historicalProof !== undefined &&
      typeof options.historicalProof !== "boolean") ||
    (options.offline !== undefined && typeof options.offline !== "boolean") ||
    (options.strictAdmins !== undefined &&
      typeof options.strictAdmins !== "boolean") ||
    (options.strictAdmins &&
      (options.source.head.principalType !== "group" ||
        options.loadExternalAuthority))
  )
    throw new KeyingVerificationError(
      "invalid_shape",
      "Invalid public history verification scope",
    );
  if (
    options.source.head.principalType === "organization" &&
    options.source.head.principalId !== options.organizationId
  )
    throw new KeyingVerificationError(
      "object_mismatch",
      "Public organization history is outside its scope",
    );
  // Validate the caller's pinned head before any cache or transport access.
  createPrincipalPolicyHistoryVerifier({
    principalType: options.source.head.principalType,
    principalId: options.source.head.principalId,
    retainedReferences: [options.source.head],
  });
  const protection = ownPrincipalHistoryProtection(options.protection);
  protection.context = serializeKeyingCanonicalJson([
    "tearleads.sdk.public-principal-history.v2",
    protection.context,
    options.strictAdmins === true,
    options.authorityGroupId ?? null,
  ]);
  const input = {
    ...options,
    source: structuredClone(options.source),
    protection,
  };
  try {
    return await recover(input, options.replay !== true);
  } finally {
    protection.localKey.fill(0);
  }
}
