import {
  generatePerfIdentity,
  openPerfEngineHost,
  type PerfEngineHost,
} from "./engineHost";
import { createMeasuredFetch, type RequestMeasurement } from "./transport";

interface Phase {
  name: string;
  startMs: number;
  durationMs: number;
}

export interface Sample {
  id: string;
  status: "running" | "passed" | "failed";
  failurePhase: string | null;
  startedAt: string;
  phases: Phase[];
  requests: RequestMeasurement[];
  localSql: { calls: number; durationMs: number };
  userId: string | null;
  organizationId: string | null;
  sessionRevoked: boolean;
}

export async function provision(input: {
  origin: string;
  runId: string;
  index: number;
  signal: AbortSignal;
}): Promise<Sample> {
  const start = performance.now();
  const sample: Sample = {
    id: `${input.runId}-${input.index}`,
    status: "running",
    failurePhase: null,
    startedAt: new Date().toISOString(),
    phases: [],
    requests: [],
    localSql: { calls: 0, durationMs: 0 },
    userId: null,
    organizationId: null,
    sessionRevoked: false,
  };
  let phase = "setup";
  async function measure<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    phase = name;
    input.signal.throwIfAborted();
    const startedAt = performance.now();
    try {
      return await operation();
    } finally {
      sample.phases.push({
        name,
        startMs: startedAt - start,
        durationMs: performance.now() - startedAt,
      });
    }
  }
  const measuredFetch = createMeasuredFetch({
    fetch: globalThis.fetch,
    origin: input.origin,
    runId: input.runId,
    sampleId: sample.id,
    startedAt: start,
    phase: () => phase,
    signal: input.signal,
    requests: sample.requests,
  });
  let host: PerfEngineHost | undefined;
  try {
    host = await measure("setup", () =>
      openPerfEngineHost({ fetchImpl: measuredFetch, origin: input.origin }),
    );
    sample.localSql = host.measurements;
    const identity = await measure("identity", () => generatePerfIdentity());
    const activeHost = host;
    const result = await measure("registration", () =>
      activeHost.register(identity),
    );
    sample.userId = result.userId;
    sample.organizationId = result.organizationId;
    await measure("login", () =>
      activeHost.login({
        challengeHex: result.challenge,
        identity,
        userId: result.userId,
      }),
    );
    await measure("logout", async () => {
      sample.sessionRevoked = await activeHost.logout();
      if (!sample.sessionRevoked) throw new Error("Session cleanup failed");
    });
    sample.status = "passed";
  } catch {
    // Raw exceptions can contain tokens, request payloads, or key material.
    // HTTP status, phase, request IDs, and sanitized cost logs explain failures.
    sample.status = "failed";
    sample.failurePhase = phase;
  } finally {
    await host?.close();
  }
  return sample;
}
