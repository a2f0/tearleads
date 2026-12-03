/**
 * Pure helpers for the API surface history: normalizing Hono's route table
 * into `METHOD /path` endpoints, diffing days, planning incremental updates,
 * and summarizing a day's endpoints by area and method.
 */

const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;
const METHOD_RANK = new Map<string, number>(
  HTTP_METHODS.map((method, index) => [method, index]),
);
const ENDPOINT_PATTERN = /^(?<method>[A-Z]+) (?<path>\/\S*)$/u;

export function isEndpoint(value: string): boolean {
  const { method } = ENDPOINT_PATTERN.exec(value)?.groups ?? {};
  return method !== undefined && METHOD_RANK.has(method);
}

export function splitEndpoint(endpoint: string): {
  readonly method: string;
  readonly path: string;
} {
  const space = endpoint.indexOf(" ");
  return { method: endpoint.slice(0, space), path: endpoint.slice(space + 1) };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Orders endpoints by path, then by conventional HTTP method order. */
export function compareEndpoints(left: string, right: string): number {
  const a = splitEndpoint(left);
  const b = splitEndpoint(right);
  return (
    compareText(a.path, b.path) ||
    (METHOD_RANK.get(a.method) ?? HTTP_METHODS.length) -
      (METHOD_RANK.get(b.method) ?? HTTP_METHODS.length) ||
    compareText(a.method, b.method)
  );
}

/** Hono's `:name` and `:name{regex}` parameters, written as OpenAPI's `{name}`. */
export function normalizeRoutePath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)(?:\{[^/]*\})?\??/gu, "{$1}");
}

export interface HonoRoute {
  readonly method: string;
  readonly path: string;
}

/** Prefix of the one line `scripts/probeApiRoutes.ts` prints its table on. */
export const API_ROUTES_MARKER = "API_ROUTES_JSON:";

export function isHonoRoute(value: unknown): value is HonoRoute {
  return (
    typeof value === "object" &&
    value !== null &&
    "method" in value &&
    typeof value.method === "string" &&
    "path" in value &&
    typeof value.path === "string"
  );
}

/** Reads the route table from the probe's output, ignoring any app logging. */
export function parseProbeOutput(stdout: string): HonoRoute[] {
  const line = stdout
    .split("\n")
    .findLast((candidate) => candidate.startsWith(API_ROUTES_MARKER));
  if (line === undefined) {
    throw new Error("The API route probe printed no route table.");
  }
  const parsed: unknown = JSON.parse(line.slice(API_ROUTES_MARKER.length));
  if (!Array.isArray(parsed) || !parsed.every(isHonoRoute)) {
    throw new Error("The API route probe printed a malformed route table.");
  }
  return parsed;
}

/**
 * Turns a Hono route table into sorted, unique endpoints. `ALL` entries are
 * middleware (`app.use`), not endpoints, so they are dropped.
 */
export function normalizeHonoRoutes(routes: readonly HonoRoute[]): string[] {
  const endpoints = new Set<string>();
  for (const route of routes) {
    const method = route.method.toUpperCase();
    if (method === "ALL") continue;
    const endpoint = `${method} ${normalizeRoutePath(route.path)}`;
    if (!isEndpoint(endpoint)) {
      throw new Error(`Unexpected Hono route: ${route.method} ${route.path}`);
    }
    endpoints.add(endpoint);
  }
  return [...endpoints].sort(compareEndpoints);
}

export function diffEndpoints(
  previous: readonly string[],
  next: readonly string[],
): { readonly added: string[]; readonly removed: string[] } {
  const before = new Set(previous);
  const after = new Set(next);
  return {
    added: next.filter((endpoint) => !before.has(endpoint)),
    removed: previous.filter((endpoint) => !after.has(endpoint)),
  };
}

interface DayTarget {
  readonly date: string;
  readonly revision: string;
}

/**
 * Keeps the longest prefix of recorded days that still matches the commit
 * days on HEAD; everything after it is measured again, because each day's
 * changes are relative to the day before.
 */
export function planApiSurfaceUpdate<Day extends DayTarget>(
  targets: readonly DayTarget[],
  recorded: readonly Day[],
): { readonly keep: Day[]; readonly pending: DayTarget[] } {
  let kept = 0;
  while (
    kept < targets.length &&
    kept < recorded.length &&
    targets[kept]?.date === recorded[kept]?.date &&
    targets[kept]?.revision === recorded[kept]?.revision
  ) {
    kept += 1;
  }
  return { keep: recorded.slice(0, kept), pending: targets.slice(kept) };
}

/** Area of an endpoint: its first path segment, or `/` for the root path. */
export function endpointArea(endpoint: string): string {
  const segment = splitEndpoint(endpoint).path.split("/")[1] ?? "";
  return segment === "" || segment.startsWith("{") ? "/" : `/${segment}`;
}

export interface ApiAreaSummary {
  readonly area: string;
  readonly endpoints: number;
  readonly methods: Readonly<Record<string, number>>;
  /** The area's endpoints, in the order they were given. */
  readonly endpointList: readonly string[];
}

export interface ApiSurfaceSummary {
  readonly endpoints: number;
  readonly paths: number;
  readonly methods: Readonly<Record<string, number>>;
  readonly areas: readonly ApiAreaSummary[];
}

function increment(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

export function summarizeEndpoints(
  endpoints: readonly string[],
): ApiSurfaceSummary {
  const methods: Record<string, number> = {};
  const areas = new Map<
    string,
    { readonly methods: Record<string, number>; readonly list: string[] }
  >();
  const paths = new Set<string>();
  for (const endpoint of endpoints) {
    const { method, path } = splitEndpoint(endpoint);
    paths.add(path);
    increment(methods, method);
    const area = endpointArea(endpoint);
    const entry = areas.get(area) ?? { methods: {}, list: [] };
    increment(entry.methods, method);
    entry.list.push(endpoint);
    areas.set(area, entry);
  }
  return {
    endpoints: endpoints.length,
    paths: paths.size,
    methods,
    areas: [...areas.entries()]
      .map(([area, entry]) => ({
        area,
        endpoints: entry.list.length,
        methods: entry.methods,
        endpointList: entry.list,
      }))
      .sort(
        (left, right) =>
          right.endpoints - left.endpoints ||
          compareText(left.area, right.area),
      ),
  };
}

/** Methods in conventional order, for stable labels such as "GET 3 · POST 2". */
export function orderedMethodCounts(
  methods: Readonly<Record<string, number>>,
): { readonly method: string; readonly count: number }[] {
  return Object.entries(methods)
    .map(([method, count]) => ({ method, count }))
    .sort(
      (left, right) =>
        (METHOD_RANK.get(left.method) ?? HTTP_METHODS.length) -
          (METHOD_RANK.get(right.method) ?? HTTP_METHODS.length) ||
        compareText(left.method, right.method),
    );
}

/** `bun run metrics:api [--full]`: `--full` re-measures every commit day. */
export function parseCollectApiSurfaceArgs(args: readonly string[]): {
  readonly full: boolean;
} {
  for (const arg of args) {
    if (arg !== "--full") throw new Error(`Unknown option: ${arg}`);
  }
  return { full: args.includes("--full") };
}

/**
 * The tail of a failed command's stderr, or the error itself when there is
 * none: a command that cannot spawn leaves `stderr` null.
 */
export function describeCommandFailure(error: unknown): string {
  const stderr =
    typeof error === "object" &&
    error !== null &&
    "stderr" in error &&
    typeof error.stderr === "string"
      ? error.stderr.trim().split("\n").slice(-15).join("\n")
      : "";
  if (stderr) return stderr;
  return error instanceof Error ? error.message : String(error);
}
