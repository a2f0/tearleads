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

/**
 * Walks every public page of `GET /principals/history` over real HTTP,
 * following 202 preparation continuations and passing `knownStateHash` on
 * subsequent pages just as the engine does.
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
    const url = new URL(path, input.origin);
    const seenProgress = new Set<string>();
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2048; attempt += 1) {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${input.token}` },
      });
      if (response.status !== 202) break;
      const pending = getProjectionPolicyHistoryOperation.responses[202].parse(
        await response.json(),
      );
      if (seenProgress.has(pending.progressToken)) {
        throw new Error("Principal history preparation stalled");
      }
      seenProgress.add(pending.progressToken);
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    if (response === undefined) {
      throw new Error(
        "Principal history preparation exceeded the fixture budget",
      );
    }
    if (response.status !== 200) {
      throw new Error(
        `Unexpected /principals/history status ${response.status}`,
      );
    }
    const body: unknown = await response.json();
    if (!isPrincipalPolicySnapshotPageResponse(body)) {
      throw new Error("Invalid /principals/history response body");
    }
    const currentState = body.currentState ?? knownCurrentState;
    if (!currentState) {
      throw new Error("Missing currentState on first /principals/history page");
    }
    knownCurrentState ??= currentState;
    const page: PrincipalPolicySnapshotPage = { ...body, currentState };
    pages.push(page);
    if (page.historyPage.nextAfterVersion === null) {
      return pages;
    }
    afterVersion = page.historyPage.nextAfterVersion;
  }
}
