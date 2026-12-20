import { until } from "./until";

export interface ObservedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

export interface Exchange extends ObservedRequest {
  status?: number;
  /** The `code` of a refused response's JSON body. */
  errorCode?: string;
  /** Parsed uncompressed JSON response body, when present. */
  responseBody?: unknown;
}

type Phase = "before-request" | "after-response";
type Decision = "release" | "drop";

interface GateWait {
  /** The operation that should reach the gate, and cannot end before it does. */
  readonly during?: Promise<unknown>;
  readonly timeoutMs?: number;
}

type Progress =
  | { readonly status: "pending" }
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly error: unknown };

function progressOf(operation: Promise<unknown>): () => Progress {
  let progress: Progress = { status: "pending" };
  void operation.then(
    () => {
      progress = { status: "succeeded" };
    },
    (error: unknown) => {
      progress = { status: "failed", error };
    },
  );
  return () => progress;
}

function describeProgress(progress: Progress): string {
  switch (progress.status) {
    case "pending":
      return "The awaited operation is still pending.";
    case "succeeded":
      return "The awaited operation has succeeded.";
    case "failed":
      return `The awaited operation has failed: ${String(progress.error)}`;
  }
}

/** A single request or response held at an explicit network boundary. */
export class NetworkGate {
  private readonly setAt = performance.now();
  private exchange: Exchange | null = null;
  private resolve: (decision: Decision) => void = () => {};
  private readonly decision = new Promise<Decision>((resolve) => {
    this.resolve = resolve;
  });

  constructor(
    readonly phase: Phase,
    readonly matches: (request: ObservedRequest) => boolean,
  ) {}

  /**
   * Waits for a matching request. With `during`, it fails as soon as that
   * operation ends without one, since the request would never come.
   */
  async wait(options: number | GateWait = {}): Promise<Exchange> {
    const { during, timeoutMs }: GateWait =
      typeof options === "number" ? { timeoutMs: options } : options;
    const progress = during && progressOf(during);
    const ended = () =>
      progress !== undefined && progress().status !== "pending";
    const label = `network gate ${this.phase}`;
    let failure = `The scenario never reached ${label}`;
    try {
      await until(() => this.exchange !== null || ended(), label, timeoutMs);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (this.exchange) return this.exchange;
    const end = progress?.();
    throw new Error(
      [
        failure,
        ...(end ? [describeProgress(end)] : []),
        "Requests since the gate was set:",
        ...[...openTransports]
          .flatMap((transport) => transport.requestsSince(this.setAt))
          .sort((one, other) => one.at - other.at)
          .map(({ line }) => line),
      ].join("\n"),
      end?.status === "failed" ? { cause: end.error } : undefined,
    );
  }

  pause(exchange: Exchange): Promise<Decision> {
    this.exchange = exchange;
    return this.decision;
  }

  release(): void {
    this.resolve("release");
  }
  drop(): void {
    this.resolve("drop");
  }
}

interface BodyRewrite {
  readonly matches: (request: ObservedRequest) => boolean;
  readonly rewrite: (body: unknown) => unknown | Promise<unknown>;
}

interface ResponseOverride {
  readonly matches: (request: ObservedRequest) => boolean;
  readonly respond: (request: ObservedRequest) => Response | null;
}

interface SentRequest {
  readonly at: number;
  readonly exchange: Exchange;
  /** What the device got, whatever the API answered. */
  outcome: "unanswered" | "answered" | "dropped" | "failed";
}

const openTransports = new Set<DeviceTransport>();

/** Device-local HTTP proxy; requests still run through the real API. */
export class DeviceTransport {
  readonly history: Exchange[] = [];
  private readonly sent: SentRequest[] = [];
  private readonly pending: NetworkGate[] = [];
  private readonly gates: NetworkGate[] = [];
  private readonly overrides: ResponseOverride[] = [];
  private readonly rewrites: BodyRewrite[] = [];
  private readonly requestRewrites: BodyRewrite[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(
    private readonly upstream: string,
    private readonly label = "device",
  ) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // Match the upstream API server and 120s sync watchdog.
      idleTimeout: 120,
      fetch: (request) => this.forward(request),
    });
    openTransports.add(this);
  }

  /**
   * A line for each request received since `start`, or still unanswered. It
   * leaves out headers and bodies, which can hold credentials.
   */
  requestsSince(start: number): { at: number; line: string }[] {
    return this.sent
      .filter(({ at, outcome }) => at >= start || outcome === "unanswered")
      .map(({ at, exchange: { errorCode, method, path, status }, outcome }) => {
        const line = [
          `  ${this.label}`,
          `${Math.round(at - start)} ms`,
          method,
          path,
          ...(status ? [status] : []),
          ...(errorCode ? [errorCode] : []),
          ...(outcome === "answered" ? [] : [outcome]),
        ].join(" ");
        return { at, line };
      });
  }

  get origin(): string {
    return this.server.url.origin;
  }

  hold(
    phase: Phase,
    matches: (request: ObservedRequest) => boolean,
  ): NetworkGate {
    const gate = new NetworkGate(phase, matches);
    this.pending.push(gate);
    this.gates.push(gate);
    return gate;
  }

  /**
   * Answers matching requests directly without forwarding upstream, when
   * `respond` returns a `Response`. Returning `null` forwards normally.
   */
  overrideResponses(
    matches: ResponseOverride["matches"],
    respond: ResponseOverride["respond"],
  ): void {
    this.overrides.push({ matches, respond });
  }

  /**
   * Replaces the JSON body of every matching successful response from now on,
   * as a dishonest server would serve it. The API itself stays honest.
   */
  rewriteResponses(
    matches: BodyRewrite["matches"],
    rewrite: BodyRewrite["rewrite"],
  ): void {
    this.rewrites.push({ matches, rewrite });
  }

  /**
   * Replaces the JSON body of every matching request from now on, before the
   * API sees it, as a client that asks for something else would send it: a
   * smaller page, as a device isolating an update asks for. Recorded
   * exchanges keep the body the SDK sent.
   */
  rewriteRequests(
    matches: BodyRewrite["matches"],
    rewrite: BodyRewrite["rewrite"],
  ): void {
    this.requestRewrites.push({ matches, rewrite });
  }

  /** The request the API is sent: the SDK's, or its rewritten JSON body. */
  private async upstreamRequest(
    exchange: Exchange,
    request: Request,
  ): Promise<Request> {
    const { pathname, search } = new URL(request.url);
    const url = new URL(pathname + search, this.upstream);
    const rewrites = this.requestRewrites.filter((entry) =>
      entry.matches(exchange),
    );
    if (rewrites.length === 0 || exchange.body === null) {
      return new Request(url, request);
    }
    let body: unknown = exchange.body;
    for (const entry of rewrites) body = await entry.rewrite(body);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    // Everything of the SDK's request but its body: a rewritten request is
    // still cancelled with its sender and follows redirects as it would.
    return new Request(url, {
      body: JSON.stringify(body),
      headers,
      method: request.method,
      redirect: request.redirect,
      signal: request.signal,
    });
  }

  private async rewritten(
    exchange: Exchange,
    response: Response,
  ): Promise<Response> {
    const rewrites = this.rewrites.filter((entry) => entry.matches(exchange));
    if (rewrites.length === 0 || !response.ok) return response;
    let body: unknown = await response.json();
    for (const entry of rewrites) body = await entry.rewrite(body);
    return Response.json(body, { status: response.status });
  }

  private matchOverride(exchange: Exchange): Response | null {
    for (const entry of this.overrides) {
      if (!entry.matches(exchange)) continue;
      const synthetic = entry.respond(exchange);
      if (synthetic) return synthetic;
    }
    return null;
  }

  private async forward(request: Request): Promise<Response> {
    const exchange = await observeRequest(request);
    this.history.push(exchange);
    const entry: SentRequest = {
      at: performance.now(),
      exchange,
      outcome: "unanswered",
    };
    this.sent.push(entry);
    try {
      const response = await this.answer(exchange, request);
      entry.outcome = response ? "answered" : "dropped";
      return response ?? new Response("Dropped by test proxy", { status: 503 });
    } catch (error) {
      entry.outcome = "failed";
      throw error;
    }
  }

  /** The response for the device, or null if a gate dropped the exchange. */
  private async answer(
    exchange: Exchange,
    request: Request,
  ): Promise<Response | null> {
    const index = this.pending.findIndex((gate) => gate.matches(exchange));
    const gate = index < 0 ? undefined : this.pending.splice(index, 1)[0];
    // A deliberate hold may outlast Bun's normal socket idle timeout.
    if (gate) this.server.timeout(request, 0);
    if (
      gate?.phase === "before-request" &&
      (await gate.pause(exchange)) === "drop"
    ) {
      return null;
    }
    const synthetic = this.matchOverride(exchange);
    if (synthetic) {
      await recordResponse(exchange, synthetic);
      return synthetic;
    }
    const response = await fetch(
      await this.upstreamRequest(exchange, request),
      // Preserve wire bytes alongside content-encoding; the SDK decodes them.
      { decompress: false },
    );
    await recordResponse(exchange, response);
    if (
      gate?.phase === "after-response" &&
      (await gate.pause(exchange)) === "drop"
    ) {
      // The server committed; the client never receives its acknowledgement.
      await response.body?.cancel();
      return null;
    }
    return this.rewritten(exchange, response);
  }

  dispose(): void {
    openTransports.delete(this);
    for (const gate of this.gates) gate.drop();
    this.server.stop(true);
  }
}

async function observeRequest(request: Request): Promise<Exchange> {
  const { pathname } = new URL(request.url);
  const body = request.headers.get("content-type")?.includes("application/json")
    ? await request
        .clone()
        .json()
        .catch(() => null)
    : null;
  return { method: request.method, path: pathname, body };
}

async function recordResponse(
  exchange: Exchange,
  response: Response,
): Promise<void> {
  exchange.status = response.status;
  const body = await jsonResponseBody(response);
  if (body !== undefined) exchange.responseBody = body;
  if (
    !response.ok &&
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    typeof body.code === "string"
  ) {
    exchange.errorCode = body.code;
  }
}

/** Parsed uncompressed JSON body of a response, read from a copy. */
async function jsonResponseBody(response: Response): Promise<unknown> {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return undefined;
  if (response.headers.has("content-encoding")) return undefined;
  return response
    .clone()
    .json()
    .catch(() => undefined);
}

export function documentWrite(documentId: string) {
  return (request: ObservedRequest): boolean => {
    const { body } = request;
    return (
      request.method === "POST" &&
      request.path.endsWith(`/documents/${documentId}/sync`) &&
      typeof body === "object" &&
      body !== null &&
      "outgoingUpdates" in body &&
      Array.isArray(body.outgoingUpdates) &&
      body.outgoingUpdates.length > 0
    );
  };
}
