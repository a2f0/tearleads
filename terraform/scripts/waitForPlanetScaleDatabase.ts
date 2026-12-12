#!/usr/bin/env bun
// Terraform external data source: waits for the PlanetScale database Terraform
// just created to report ready before roles are created on it. Reads
// {"organization", "database"} on stdin and prints {"ready": "true"}.

interface Query {
  readonly database: string;
  readonly organization: string;
}

type DatabaseStatus = "pending" | "ready" | "wrong-engine";

const readinessTimeoutMs = 10 * 60 * 1000;
const pollIntervalMs = 5_000;
const requestTimeoutMs = 30_000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    fail(`${name} is required`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseQuery(text: string): Query {
  let query: unknown;
  try {
    query = JSON.parse(text);
  } catch (error) {
    fail(`Invalid query JSON: ${errorMessage(error)}`);
  }
  if (
    typeof query === "object" &&
    query !== null &&
    "organization" in query &&
    typeof query.organization === "string" &&
    "database" in query &&
    typeof query.database === "string"
  ) {
    return { database: query.database, organization: query.organization };
  }
  fail("Expected a query with string organization and database");
}

function databaseStatus(body: unknown): DatabaseStatus {
  if (
    typeof body !== "object" ||
    body === null ||
    !("kind" in body) ||
    body.kind !== "postgresql"
  ) {
    return "wrong-engine";
  }
  const ready = "ready" in body && body.ready === true;
  const settled = "state" in body && body.state === "ready";
  return ready && settled ? "ready" : "pending";
}

async function fetchDatabase(
  url: string,
  authorization: string,
): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!response.ok) {
    fail(`PlanetScale readiness request failed: HTTP ${response.status}`);
  }
  return response.json();
}

async function waitForDatabase(): Promise<void> {
  const query = parseQuery(await Bun.stdin.text());
  const organization = encodeURIComponent(query.organization);
  const database = encodeURIComponent(query.database);
  const url = `https://api.planetscale.com/v1/organizations/${organization}/databases/${database}`;
  const authorization = `${requireEnv("PLANETSCALE_SERVICE_TOKEN_ID")}:${requireEnv("PLANETSCALE_SERVICE_TOKEN")}`;
  const deadline = performance.now() + readinessTimeoutMs;
  while (performance.now() < deadline) {
    const status = databaseStatus(await fetchDatabase(url, authorization));
    if (status === "wrong-engine") {
      fail("PlanetScale database has the wrong engine");
    }
    if (status === "ready") {
      console.log(JSON.stringify({ ready: "true" }));
      return;
    }
    await Bun.sleep(pollIntervalMs);
  }
  fail("PlanetScale database did not become ready within 10 minutes");
}

waitForDatabase().catch((error: unknown) => {
  fail(`PlanetScale readiness request failed: ${errorMessage(error)}`);
});
