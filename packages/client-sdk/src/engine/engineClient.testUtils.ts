import { expect } from "bun:test";
import type { CoLocatedSyncNetworkOptions } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from ".";

type AnswerOf<TKind extends EngineClientCommandResult["kind"]> = Extract<
  EngineClientCommandResult,
  { readonly kind: TKind }
>;

function isAnswerOf<TKind extends EngineClientCommandResult["kind"]>(
  kind: TKind,
  answer: EngineClientCommandResult,
): answer is AnswerOf<TKind> {
  return answer.kind === kind;
}

/** Runs `command`, and expects an answer of `kind`. */
export async function answerOf<TKind extends EngineClientCommandResult["kind"]>(
  kind: TKind,
  client: EngineClient,
  command: EngineClientCommand,
): Promise<AnswerOf<TKind>> {
  const answer = await client.dispatch(command);
  if (!isAnswerOf(kind, answer)) {
    throw new Error(
      `Expected ${kind}, but the engine answered ${answer.kind}.`,
    );
  }
  return answer;
}

/** Answers each request with what `bodyFor` has for its URL, and lists the URLs. */
export function recordedFetch(bodyFor: (url: string) => unknown) {
  const urls: string[] = [];
  const fetchImpl: NonNullable<
    CoLocatedSyncNetworkOptions["fetchImpl"]
  > = async (input) => {
    const url = String(input);
    urls.push(url);
    return jsonResponse(bodyFor(url));
  };
  return { fetchImpl, urls };
}

/** An API answer of `body`. */
export function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

/** What the API answers to a first crawl of an account with nothing in it. */
export const EMPTY_ROOT_LANE = {
  results: [
    {
      laneId: "root",
      page: {
        hasMore: false,
        items: [],
        nextWatermark: null,
        tombstones: [],
      },
    },
  ],
};

/** Expects the worker to take each of `valid` and refuse each of `invalid`. */
export function expectRequestChecks(requests: {
  readonly invalid: ReadonlyArray<unknown>;
  readonly valid: ReadonlyArray<unknown>;
}): void {
  for (const request of requests.valid) {
    expect(isCoLocatedRustEngineRequest(request)).toBe(true);
  }
  for (const request of requests.invalid) {
    expect(isCoLocatedRustEngineRequest(request)).toBe(false);
  }
}
