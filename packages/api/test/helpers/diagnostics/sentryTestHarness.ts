import { expect, spyOn } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServerDiagnostics } from "@tearleads/diagnostics/server";
import { z } from "zod";

const TEST_SENTRY_DSN = `https://${"a".repeat(32)}@o1.ingest.us.sentry.io/1`;

const SentryEnvelopeEventSchema = z.object({
  dist: z.string().optional(),
  environment: z.string().optional(),
  exception: z
    .object({
      values: z.array(
        z.object({
          mechanism: z.unknown().optional(),
          stacktrace: z
            .object({
              frames: z.array(z.unknown()),
            })
            .optional(),
          type: z.string().optional(),
          value: z.string().optional(),
        }),
      ),
    })
    .optional(),
  release: z.string().optional(),
  tags: z
    .looseObject({
      api_cause_type: z.string().optional(),
      api_error_code: z.string().optional(),
      api_error_status: z.string().optional(),
      api_operation: z.string().optional(),
      api_stack: z.string().optional(),
      diagnostic_source: z.string().optional(),
    })
    .optional(),
});

export type SentryEnvelopeEvent = z.infer<typeof SentryEnvelopeEventSchema>;

function parseEnvelopeEvent(envelopeBody: string): SentryEnvelopeEvent {
  return SentryEnvelopeEventSchema.parse(
    JSON.parse(envelopeBody.trim().split("\n")[2] ?? "{}"),
  );
}

/**
 * Compiles a fixture module with `apiDiagnosticsBuildOptions`, deploys only the
 * compiled executable into an isolated temp directory, deletes the build
 * directory, and runs it for each requested environment while verifying no
 * private strings or local filesystem paths leak in the captured envelope.
 */
export async function compileAndRunDeployedSentryFixture(input: {
  readonly buildPrefix: string;
  readonly deployPrefix: string;
  readonly environments: readonly string[];
  readonly fixtureSource: string;
  readonly forbiddenOutputs: readonly string[];
  readonly root: string;
}): Promise<
  Array<{
    readonly environment: string;
    readonly event: SentryEnvelopeEvent;
    readonly output: string;
  }>
> {
  const directory = await mkdtemp(join(tmpdir(), input.buildPrefix));
  const deployed = await mkdtemp(join(tmpdir(), input.deployPrefix));
  const diagnosticsBuildPath = join(
    input.root,
    "packages/api/scripts/diagnosticsBuild.ts",
  );
  try {
    await Bun.write(join(directory, "fixture.ts"), input.fixtureSource);
    await Bun.write(
      join(directory, "build.ts"),
      `
import { apiDiagnosticsBuildOptions } from ${JSON.stringify(diagnosticsBuildPath)};
const result = await Bun.build({
  entrypoints: [${JSON.stringify(join(directory, "fixture.ts"))}],
  compile: { outfile: ${JSON.stringify(join(directory, "fixture"))} }, target: "bun",
  ...apiDiagnosticsBuildOptions(${JSON.stringify(input.root)}),
});
if (!result.success) process.exit(1);
`,
    );
    const build = Bun.spawn([process.execPath, join(directory, "build.ts")], {
      cwd: input.root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await build.exited).toBe(0);
    await copyFile(join(directory, "fixture"), join(deployed, "fixture"));
    // Deployment copies only the executable; no source or sibling map survives.
    await rm(directory, { recursive: true, force: true });

    const results: Array<{
      readonly environment: string;
      readonly event: SentryEnvelopeEvent;
      readonly output: string;
    }> = [];
    for (const environment of input.environments) {
      const run = Bun.spawn([join(deployed, "fixture")], {
        cwd: deployed,
        env: {
          ...process.env,
          API_SENTRY_DSN: TEST_SENTRY_DSN,
          API_SENTRY_ENVIRONMENT: environment,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(run.stdout).text();
      expect(await run.exited).toBe(0);
      for (const forbidden of [
        ...input.forbiddenOutputs,
        input.root,
        directory,
        deployed,
      ]) {
        expect(output).not.toContain(forbidden);
      }
      results.push({
        environment,
        event: parseEnvelopeEvent(output),
        output,
      });
    }
    return results;
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(deployed, { recursive: true, force: true });
  }
}

/**
 * Captures a single sanitized server-diagnostics envelope emitted for `error`,
 * verifying that `secret` never appears in the outbound payload.
 */
export async function captureSanitizedDiagnosticsEvent(input: {
  readonly error: unknown;
  readonly operation: Parameters<
    ReturnType<typeof createServerDiagnostics>["captureError"]
  >[2];
  readonly secret: string;
  readonly source: "background-error" | "request-error";
}): Promise<SentryEnvelopeEvent> {
  const requests: RequestInit[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        requests.push(init ?? {});
        return new Response(null, { status: 200 });
      },
      { preconnect: () => {} },
    ),
  );
  const client = createServerDiagnostics({
    dsn: TEST_SENTRY_DSN,
    environment: "staging",
    release: `tearleads-api@${"b".repeat(40)}`,
    dist: "staging",
    origin: "",
    scriptPath: "",
    runtime: "api",
    serverSourceRoot: "/synthetic-build",
    scriptPaths: new Set(),
  });
  try {
    client.captureError(input.error, input.source, input.operation);
    await client.flush();
    expect(requests).toHaveLength(1);
    const body = String(requests[0]?.body);
    expect(body).not.toContain(input.secret);
    return parseEnvelopeEvent(body);
  } finally {
    await client.close();
    fetchSpy.mockRestore();
  }
}
