import { isPlainRecord, prop } from "./coLocatedRustWorkerValidators";

const PULL_BATCH_PATH = "/documents/pulls/query";
/**
 * How the API writes a refused item of a batched pull. JSON escapes the quotes
 * inside a string, so the contents of a document cannot look like one.
 */
const REFUSED_PULL_ITEM = '"status":402';

interface AnsweredSyncRequest {
  readonly body: Uint8Array;
  readonly method: string;
  readonly status: number;
  readonly url: string;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readOrganizationId(refusal: unknown): string | null {
  const id = isPlainRecord(refusal) ? prop(refusal, "organizationId") : null;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function readRefusedPullItem(item: unknown): string | null {
  const failure = isPlainRecord(item) ? prop(item, "failure") : null;
  return isPlainRecord(failure) && prop(failure, "status") === 402
    ? readOrganizationId(prop(failure, "body"))
    : null;
}

function namedOnce(
  organizationIds: ReadonlyArray<string | null>,
): ReadonlyArray<string> {
  const named = organizationIds.filter((id) => id !== null);
  return Array.from(new Set(named));
}

function isPullBatch(request: AnsweredSyncRequest): boolean {
  return (
    request.status === 200 &&
    request.method.toUpperCase() === "POST" &&
    request.url.endsWith(PULL_BATCH_PATH)
  );
}

/**
 * The organizations whose billing made the API refuse a request, or items of a
 * batched pull. A 402 that names no organization did not come from the API, so
 * it blocks none.
 */
export function organizationsRefusedForPayment(
  request: AnsweredSyncRequest,
): ReadonlyArray<string> {
  if (request.status === 402) {
    const refusal = parseJson(new TextDecoder().decode(request.body));
    return namedOnce([readOrganizationId(refusal)]);
  }
  if (!isPullBatch(request)) {
    return [];
  }
  const text = new TextDecoder().decode(request.body);
  // Pages can be large, and nearly none of them holds a refusal.
  const batch = text.includes(REFUSED_PULL_ITEM) ? parseJson(text) : null;
  const results = isPlainRecord(batch) ? prop(batch, "results") : null;
  return Array.isArray(results)
    ? namedOnce(results.map(readRefusedPullItem))
    : [];
}

/** Tells the host which organizations a response says cannot sync, if any. */
export function reportPaymentRequired(
  listener: ((organizationId: string) => void) | undefined,
  request: AnsweredSyncRequest,
): void {
  if (!listener) {
    return;
  }
  for (const organizationId of organizationsRefusedForPayment(request)) {
    try {
      listener(organizationId);
    } catch {
      // Host listeners must never keep a response from the engine.
    }
  }
}
