import { LocalSchemaStatus } from "@tearleads/core";
import { getRustPersistenceClient } from "../../shared/rustClient";
import {
  LOCAL_SCHEMA_BASELINE,
  type LocalSchemaMigration,
  type LocalSchemaStep,
} from "./localSchemaMigrations";

/**
 * Where a local database stands against this build's migrations, classified by
 * `tearleads-client` (`ClientPersistenceService.ClassifyLocalSchema`).
 */
export type LocalSchemaState =
  | {
      readonly status: "fresh";
      readonly record: ReadonlyArray<LocalSchemaStep>;
    }
  | {
      readonly status: "legacy";
      readonly record: ReadonlyArray<LocalSchemaStep>;
      readonly pending: ReadonlyArray<LocalSchemaMigration>;
    }
  | {
      readonly status: "behind";
      readonly version: number;
      readonly pending: ReadonlyArray<LocalSchemaMigration>;
    }
  | { readonly status: "current"; readonly version: number }
  | {
      readonly status: "ahead";
      readonly version: number;
      readonly supported: number;
    }
  | { readonly status: "diverged"; readonly reason: string };

function readStep(
  row: Readonly<Record<string, unknown>>,
): LocalSchemaStep | null {
  const { name, version } = row;
  if (typeof name !== "string" || !Number.isSafeInteger(version)) return null;
  return { name, version: Number(version) };
}

/** Parses ledger rows; null when any row is malformed. */
export function parseLocalSchemaLedger(
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): LocalSchemaStep[] | null {
  const steps: LocalSchemaStep[] = [];
  for (const row of rows) {
    const step = readStep(row);
    if (!step) return null;
    steps.push(step);
  }
  return steps.sort((left, right) => left.version - right.version);
}

export function classifyLocalSchema(input: {
  readonly ledger: ReadonlyArray<LocalSchemaStep> | null;
  readonly hasUserTables: boolean;
  readonly migrations: ReadonlyArray<LocalSchemaMigration>;
}): LocalSchemaState {
  const response = getRustPersistenceClient().classifyLocalSchema({
    hasUserTables: input.hasUserTables,
    ledger: (input.ledger ?? []).map(({ name, version }) => ({
      name,
      version,
    })),
    ledgerMalformed: input.ledger === null,
    migrations: input.migrations.map(({ name, version }) => ({
      name,
      version,
    })),
  });

  const pendingVersions = new Set(response.pendingVersions);
  const pending = input.migrations.filter((migration) =>
    pendingVersions.has(migration.version),
  );
  const record = response.recordSteps.map(({ name, version }) =>
    version === LOCAL_SCHEMA_BASELINE.version &&
    name === LOCAL_SCHEMA_BASELINE.name
      ? LOCAL_SCHEMA_BASELINE
      : { name, version },
  );

  switch (response.status) {
    case LocalSchemaStatus.FRESH:
      return { record, status: "fresh" };
    case LocalSchemaStatus.LEGACY:
      return { pending, record, status: "legacy" };
    case LocalSchemaStatus.BEHIND:
      return { pending, status: "behind", version: response.version };
    case LocalSchemaStatus.CURRENT:
      return { status: "current", version: response.version };
    case LocalSchemaStatus.AHEAD:
      return {
        status: "ahead",
        supported: response.supported,
        version: response.version,
      };
    case LocalSchemaStatus.DIVERGED:
      return { reason: response.divergedReason, status: "diverged" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected local schema status: ${String(response.status)}`,
      );
  }
}

/** The error a state that cannot be opened raises, or null. */
export function localSchemaStateError(state: LocalSchemaState): Error | null {
  if (state.status === "ahead") {
    return new Error(
      `Local database schema version ${state.version} is newer than this app supports (${state.supported}); update the app before opening it`,
    );
  }
  if (state.status === "diverged") {
    return new Error(
      `Local database schema history does not match this app: ${state.reason}`,
    );
  }
  return null;
}
