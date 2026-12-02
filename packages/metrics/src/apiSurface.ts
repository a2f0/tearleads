/**
 * Daily API surface history (`packages/metrics/data/apiSurface.json`): the
 * HTTP endpoints `packages/api` registers with Hono on the last first-parent
 * commit of each day, stored as per-day additions and removals so the file
 * stays small and doubles as a changelog.
 */

import { readFile } from "node:fs/promises";
import { compareEndpoints, isEndpoint } from "./apiSurfaceLogic";

export const API_SURFACE_SCHEMA_VERSION = 1 as const;

/** One measured commit day; `added`/`removed` are relative to the day before. */
export interface ApiSurfaceDay {
  readonly date: string;
  readonly revision: string;
  readonly endpoints: number;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

export interface ApiSurfaceHistory {
  readonly schemaVersion: typeof API_SURFACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly days: readonly ApiSurfaceDay[];
}

/** A day with its full endpoint list, rebuilt by replaying the changes. */
export interface ResolvedApiSurfaceDay extends ApiSurfaceDay {
  readonly endpointList: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string at ${path}`);
  }
  return value;
}

function requireEndpointList(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Expected array at ${path}`);
  const list = value.map((entry, index) => {
    if (typeof entry !== "string" || !isEndpoint(entry)) {
      throw new Error(
        `Expected "METHOD /path" endpoint at ${path}[${index}]: ${String(entry)}`,
      );
    }
    return entry;
  });
  for (let index = 1; index < list.length; index++) {
    if (compareEndpoints(list[index - 1] ?? "", list[index] ?? "") >= 0) {
      throw new Error(`Expected sorted, unique endpoints at ${path}`);
    }
  }
  return list;
}

function parseDay(value: unknown, index: number): ApiSurfaceDay {
  const path = `days[${index}]`;
  if (!isRecord(value)) throw new Error(`Expected object at ${path}`);
  const { date: rawDate, revision, endpoints, added, removed } = value;
  const date = requireString(rawDate, `${path}.date`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error(`Invalid ISO date at ${path}.date: ${date}`);
  }
  if (
    typeof endpoints !== "number" ||
    !Number.isInteger(endpoints) ||
    endpoints < 0
  ) {
    throw new Error(`Expected non-negative integer at ${path}.endpoints`);
  }
  return {
    date,
    revision: requireString(revision, `${path}.revision`),
    endpoints,
    added: requireEndpointList(added, `${path}.added`),
    removed: requireEndpointList(removed, `${path}.removed`),
  };
}

/** Applies one day's removals, then additions, to the running endpoint set. */
function applyDayChanges(
  current: Set<string>,
  day: ApiSurfaceDay,
  index: number,
): void {
  const removed = new Set(day.removed);
  const both = day.added.find((endpoint) => removed.has(endpoint));
  if (both !== undefined) {
    throw new Error(`days[${index}] both adds and removes ${both}`);
  }
  for (const endpoint of day.removed) {
    if (!current.delete(endpoint)) {
      throw new Error(
        `days[${index}] removes ${endpoint}, which is not present`,
      );
    }
  }
  for (const endpoint of day.added) {
    if (current.has(endpoint)) {
      throw new Error(`days[${index}] adds ${endpoint}, already present`);
    }
    current.add(endpoint);
  }
}

/**
 * Replays every day's changes in order, failing when a change does not apply
 * (adding a present endpoint, removing an absent one, or both at once) or a
 * day's recorded `endpoints` count disagrees with the replayed list.
 */
export function resolveApiSurfaceDays(
  days: readonly ApiSurfaceDay[],
): ResolvedApiSurfaceDay[] {
  const current = new Set<string>();
  let previousDate = "";
  return days.map((day, index) => {
    if (day.date <= previousDate) {
      throw new Error(`Expected ascending unique dates at days[${index}]`);
    }
    previousDate = day.date;
    applyDayChanges(current, day, index);
    if (current.size !== day.endpoints) {
      throw new Error(
        `days[${index}] records ${day.endpoints} endpoints but its changes replay to ${current.size}`,
      );
    }
    return { ...day, endpointList: [...current].sort(compareEndpoints) };
  });
}

export function parseApiSurfaceHistory(text: string): ApiSurfaceHistory {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error("Expected API surface history to be a JSON object.");
  }
  const { schemaVersion, generatedAt, days: rawDays } = parsed;
  if (schemaVersion !== API_SURFACE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported API surface schemaVersion: ${String(schemaVersion)}`,
    );
  }
  if (!Array.isArray(rawDays)) throw new Error("Expected array at root.days");
  const days = rawDays.map((entry, index) => parseDay(entry, index));
  resolveApiSurfaceDays(days);
  return {
    schemaVersion: API_SURFACE_SCHEMA_VERSION,
    generatedAt: requireString(generatedAt, "root.generatedAt"),
    days,
  };
}

export async function loadApiSurfaceHistory(
  filePath: string,
): Promise<ApiSurfaceHistory> {
  return parseApiSurfaceHistory(await readFile(filePath, "utf8"));
}

/** One line per day so new days append as small diffs. */
export function formatApiSurfaceHistory(history: ApiSurfaceHistory): string {
  const days = history.days
    .map((day) => {
      const { date, revision, endpoints, added, removed } = day;
      const entry = {
        date,
        revision,
        endpoints,
        ...(added.length > 0 ? { added } : {}),
        ...(removed.length > 0 ? { removed } : {}),
      };
      return `    ${JSON.stringify(entry)}`;
    })
    .join(",\n");
  return [
    "{",
    `  "schemaVersion": ${history.schemaVersion},`,
    `  "generatedAt": ${JSON.stringify(history.generatedAt)},`,
    '  "days": [',
    days,
    "  ]",
    "}",
    "",
  ].join("\n");
}
