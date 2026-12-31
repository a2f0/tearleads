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
import { followPreparedProjectionResponse } from "../projectionRouteHistory";

const SOURCE_HEAD_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "stateHash",
  "keyEpoch",
  "keyFingerprint",
] as const;

function matchesSourceHead(
  state: PrincipalStateResponse,
  head: PrincipalPolicyHistorySourceResponse["head"],
): boolean {
  return SOURCE_HEAD_FIELDS.every((field) => state[field] === head[field]);
}

function assertPageContinuesHistory(
  page: PrincipalPolicySnapshotPage,
  head: PrincipalPolicyHistorySourceResponse["head"],
  afterVersion: number,
  pinnedPage: PrincipalPolicySnapshotPage | undefined,
): void {
  if (!matchesSourceHead(page.currentState, head)) {
    throw new Error("/principals/history page head disagreed with source head");
  }
  if (
    pinnedPage &&
    (!Bun.deepEquals(page.currentProjection, pinnedPage.currentProjection) ||
      !Bun.deepEquals(page.currentGrants, pinnedPage.currentGrants))
  ) {
    throw new Error(
      "/principals/history page changed currentProjection or currentGrants",
    );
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

/**
 * Walks every public page of `GET /principals/history` over real HTTP,
 * following 202 preparation continuations, checking head, projection, grant,
 * and cursor continuity, and enforcing `knownStateHash` omission on subsequent
 * pages.
 */
export async function fetchProjectionPolicyHistoryPages(input: {
  readonly origin: string;
  readonly source: PrincipalPolicyHistorySourceResponse;
  readonly token: string;
}): Promise<PrincipalPolicySnapshotPage[]> {
  const pages: PrincipalPolicySnapshotPage[] = [];
  let afterVersion = 0;
  let pinnedPage: PrincipalPolicySnapshotPage | undefined;
  while (true) {
    const path = operationRequestPathWithQuery(
      getProjectionPolicyHistoryOperation,
      {},
      {
        grant: input.source.grant,
        afterVersion,
        ...(pinnedPage
          ? { knownStateHash: pinnedPage.currentState.stateHash }
          : {}),
      },
    );
    const url = new URL(path, input.origin);
    const response = await followPreparedProjectionResponse(
      () => fetch(url, { headers: { Authorization: `Bearer ${input.token}` } }),
      25,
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
    if (pinnedPage && body.currentState !== null) {
      throw new Error(
        "Server returned currentState despite knownStateHash being sent",
      );
    }
    if (!pinnedPage && body.currentState === null) {
      throw new Error("Missing currentState on first /principals/history page");
    }
    const currentState = pinnedPage?.currentState ?? body.currentState;
    if (!currentState) {
      throw new Error("Missing currentState on /principals/history page");
    }
    const page: PrincipalPolicySnapshotPage = { ...body, currentState };
    assertPageContinuesHistory(
      page,
      input.source.head,
      afterVersion,
      pinnedPage,
    );
    pinnedPage ??= page;
    pages.push(page);
    if (page.historyPage.nextAfterVersion === null) {
      return pages;
    }
    afterVersion = page.historyPage.nextAfterVersion;
  }
}
