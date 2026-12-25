import {
  getProjectionPolicyHistoryOperation,
  operationRequestPathWithQuery,
} from "@tearleads/validators/operation";
import {
  isPrincipalPolicySnapshotPageResponse,
  type PrincipalPolicyHistorySourceResponse,
  type PrincipalPolicySnapshotPage,
  type PrincipalStateResponse,
} from "@tearleads/validators/response";

function matchesSourceHead(
  state: PrincipalStateResponse,
  head: PrincipalPolicyHistorySourceResponse["head"],
): boolean {
  return (
    state.principalType === head.principalType &&
    state.principalId === head.principalId &&
    state.version === head.version &&
    state.stateHash === head.stateHash &&
    state.keyEpoch === head.keyEpoch &&
    state.keyFingerprint === head.keyFingerprint
  );
}

function assertPageContinuesHistory(
  page: PrincipalPolicySnapshotPage,
  head: PrincipalPolicyHistorySourceResponse["head"],
  afterVersion: number,
): void {
  if (!matchesSourceHead(page.currentState, head)) {
    throw new Error("/principals/history page head disagreed with source head");
  }
  const through = afterVersion + page.previousStates.length;
  const consecutive = page.previousStates.every(
    ({ state }, index) =>
      state.version === afterVersion + index + 1 &&
      state.principalId === head.principalId &&
      state.principalType === head.principalType,
  );
  if (
    page.historyPage.afterVersion !== afterVersion ||
    through >= head.version ||
    !consecutive
  ) {
    throw new Error(
      "/principals/history page broke version or principal continuity",
    );
  }
  const next = page.historyPage.nextAfterVersion;
  if (next === null) {
    if (through !== head.version - 1) {
      throw new Error("/principals/history ended before source head");
    }
    return;
  }
  if (next <= afterVersion || next >= head.version - 1 || next !== through) {
    throw new Error("/principals/history cursor did not advance cleanly");
  }
}

async function fetchPreparedHistoryPage(
  url: URL,
  token: string,
): Promise<Response> {
  const seenProgress = new Set<string>();
  for (let attempt = 0; attempt < 2048; attempt += 1) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status !== 202) return response;
    const pending = getProjectionPolicyHistoryOperation.responses[202].parse(
      await response.json(),
    );
    if (seenProgress.has(pending.progressToken)) {
      throw new Error("Principal history preparation stalled");
    }
    seenProgress.add(pending.progressToken);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Principal history preparation exceeded the fixture budget");
}

/**
 * Walks every public page of `GET /principals/history` over real HTTP,
 * following 202 preparation continuations, checking head and cursor
 * continuity, and enforcing `knownStateHash` omission on subsequent pages.
 */
export async function fetchProjectionPolicyHistoryPages(input: {
  readonly origin: string;
  readonly source: PrincipalPolicyHistorySourceResponse;
  readonly token: string;
}): Promise<PrincipalPolicySnapshotPage[]> {
  const pages: PrincipalPolicySnapshotPage[] = [];
  let afterVersion = 0;
  let knownCurrentState: PrincipalStateResponse | undefined;
  while (true) {
    const path = operationRequestPathWithQuery(
      getProjectionPolicyHistoryOperation,
      {},
      {
        grant: input.source.grant,
        afterVersion,
        ...(knownCurrentState
          ? { knownStateHash: knownCurrentState.stateHash }
          : {}),
      },
    );
    const response = await fetchPreparedHistoryPage(
      new URL(path, input.origin),
      input.token,
    );
    if (response.status !== 200) {
      throw new Error(
        `Unexpected /principals/history status ${response.status}`,
      );
    }
    const body: unknown = await response.json();
    if (!isPrincipalPolicySnapshotPageResponse(body)) {
      throw new Error("Invalid /principals/history response body");
    }
    if (knownCurrentState && body.currentState !== null) {
      throw new Error(
        "Server returned currentState despite knownStateHash being sent",
      );
    }
    if (!knownCurrentState && body.currentState === null) {
      throw new Error("Missing currentState on first /principals/history page");
    }
    const currentState = knownCurrentState ?? body.currentState;
    if (!currentState) {
      throw new Error("Missing currentState on /principals/history page");
    }
    knownCurrentState ??= currentState;
    const page: PrincipalPolicySnapshotPage = { ...body, currentState };
    assertPageContinuesHistory(page, input.source.head, afterVersion);
    pages.push(page);
    if (page.historyPage.nextAfterVersion === null) {
      return pages;
    }
    afterVersion = page.historyPage.nextAfterVersion;
  }
}
