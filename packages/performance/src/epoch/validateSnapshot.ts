import type {
  EpochBaselineRow,
  EpochCanariesMetrics,
  EpochCanaryEntry,
  EpochHydrationRow,
  EpochInventoryMetrics,
  EpochPlansMetrics,
  EpochRealtimeRow,
  EpochReloadRow,
  EpochRotationRow,
  EpochScenarioEntry,
  EpochScenariosMetrics,
} from "./schema";
import {
  optionalPgBytesReturned,
  optionalReloadBytes,
  requireArray,
  requireBoolean,
  requireFiniteNumber,
  requireNullableFiniteNumber,
  requireNullableString,
  requireObject,
  requireRealtimePass,
  requireString,
  requireStringArray,
} from "./validate";

interface RowReaders {
  readonly num: (field: string) => number;
  readonly opt: (field: string) => number | null;
  readonly str: (field: string) => string;
  readonly nullableStr: (field: string) => string | null;
  readonly bool: (field: string) => boolean;
  readonly strArr: (field: string) => readonly string[];
}

function rowReaders(row: Record<string, unknown>, path: string): RowReaders {
  return {
    num: (field) => requireFiniteNumber(row, field, path),
    opt: (field) => requireNullableFiniteNumber(row, field, path),
    str: (field) => requireString(row, field, path),
    nullableStr: (field) => requireNullableString(row, field, path),
    bool: (field) => requireBoolean(row, field, path),
    strArr: (field) => requireStringArray(row, field, path),
  };
}

function parseSectionRows<T>(
  raw: unknown,
  path: string,
  section: string,
  parseRow: (row: Record<string, unknown>, fields: RowReaders) => T,
): readonly T[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${path} ${section} must be an array.`);
  }
  return raw.map((entry, idx) => {
    const row = requireObject(entry, `${path} ${section}[${idx}]`);
    return parseRow(row, rowReaders(row, path));
  });
}

function parseObjectList<T>(
  record: Record<string, unknown>,
  field: string,
  path: string,
  label: string,
  parseItem: (fields: RowReaders) => T,
): readonly T[] {
  return requireArray(record, field, path).map((entry, idx) =>
    parseItem(
      rowReaders(requireObject(entry, `${path} ${label}[${idx}]`), path),
    ),
  );
}

function parseDbInventoryCounts({ num }: RowReaders) {
  return {
    columns: num("columns"),
    indexes: num("indexes"),
    duplicateIndexes: num("duplicateIndexes"),
    unreadTables: num("unreadTables"),
    unreadColumns: num("unreadColumns"),
  };
}

function nestedReaders(
  parent: Record<string, unknown>,
  key: string,
  section: string,
  path: string,
): RowReaders {
  return rowReaders(
    requireObject(Reflect.get(parent, key), `${path} ${section}.${key}`),
    path,
  );
}

export function parseInventorySection(
  raw: unknown,
  path: string,
): EpochInventoryMetrics {
  const inv = requireObject(raw, `${path} inventory`);
  const pg = nestedReaders(inv, "postgres", "inventory", path);
  const sq = nestedReaders(inv, "sqlite", "inventory", path);
  const oa = nestedReaders(inv, "openapi", "inventory", path);
  const ca = nestedReaders(inv, "canaries", "inventory", path);
  return {
    postgres: {
      tables: pg.num("tables"),
      migrations: pg.num("migrations"),
      ...parseDbInventoryCounts(pg),
    },
    sqlite: {
      totalTables: sq.num("totalTables"),
      sdkTables: sq.num("sdkTables"),
      appProjectionTables: sq.num("appProjectionTables"),
      ...parseDbInventoryCounts(sq),
    },
    openapi: {
      paths: oa.num("paths"),
      operations: oa.num("operations"),
      distinctResponseFields: oa.num("distinctResponseFields"),
      unreadResponseFieldLeads: oa.num("unreadResponseFieldLeads"),
      unreadFields: oa.strArr("unreadFields"),
    },
    canaries: {
      budgetAssertions: ca.num("budgetAssertions"),
      driftedPhases: ca.num("driftedPhases"),
      maxHeadroom: ca.num("maxHeadroom"),
      totalHeadroom: ca.num("totalHeadroom"),
    },
  };
}

function parseCanarySharedFields({ num, opt }: RowReaders) {
  return {
    wallMs: num("wallMs"),
    requests: opt("requests"),
    requestBytes: opt("requestBytes"),
    responseBytes: opt("responseBytes"),
    redundantBytes: opt("redundantBytes"),
    exactHeadRereads: opt("exactHeadRereads"),
    apiStatements: opt("apiStatements"),
    apiTxStatements: opt("apiTxStatements"),
    apiPureReadRepeats: opt("apiPureReadRepeats"),
    clientSqlStatements: opt("clientSqlStatements"),
    clientSqlMaxHoldMs: opt("clientSqlMaxHoldMs"),
  };
}

export function parseCanariesSection(
  raw: unknown,
  path: string,
): EpochCanariesMetrics {
  const c = requireObject(raw, `${path} canaries`);
  const fields = rowReaders(c, path);
  const { num, opt } = fields;
  return {
    canaryCount: num("canaryCount"),
    ...parseCanarySharedFields(fields),
    echoBytes: opt("echoBytes"),
    redeliveredBytes: opt("redeliveredBytes"),
    reDownloadedUploadBytes: opt("reDownloadedUploadBytes"),
    manifestCitations: opt("manifestCitations"),
    wsHints: num("wsHints"),
    apiLockHoldStatements: opt("apiLockHoldStatements"),
    apiSameKeyRepeats: opt("apiSameKeyRepeats"),
    clientSqlInLock: opt("clientSqlInLock"),
    clientSqlDurationMs: opt("clientSqlDurationMs"),
    clientSqlMutations: opt("clientSqlMutations"),
    clientSqlTxControls: opt("clientSqlTxControls"),
    clientSqlMaxWaitMs: opt("clientSqlMaxWaitMs"),
    topApiRoutes: parseObjectList(
      c,
      "topApiRoutes",
      path,
      "topApiRoutes",
      (r) => ({
        route: r.str("route"),
        requests: r.num("requests"),
        statements: r.num("statements"),
        txStatements: r.num("txStatements"),
        lockHoldStatements: r.num("lockHoldStatements"),
        pureReadRepeats: r.opt("pureReadRepeats"),
      }),
    ),
    topClientQueries: parseObjectList(
      c,
      "topClientQueries",
      path,
      "topClientQueries",
      (r) => ({
        sql: r.str("sql"),
        count: r.num("count"),
        durationMs: r.num("durationMs"),
      }),
    ),
    byCanary: parseObjectList<EpochCanaryEntry>(
      c,
      "byCanary",
      path,
      "canaries.byCanary",
      (r) => ({
        canary: r.str("canary"),
        ...parseCanarySharedFields(r),
      }),
    ),
  };
}

function parseScenarioMetricFields({ num, opt }: RowReaders) {
  return {
    wallMs: num("wallMs"),
    requests: num("requests"),
    conflicts: num("conflicts"),
    requestBytes: num("requestBytes"),
    responseBytes: num("responseBytes"),
    apiStatements: opt("apiStatements"),
    pureReadRepeats: opt("pureReadRepeats"),
    clientSqlStatements: opt("clientSqlStatements"),
  };
}

export function parseScenariosSection(
  raw: unknown,
  path: string,
): EpochScenariosMetrics {
  const s = requireObject(raw, `${path} scenarios`);
  const fields = rowReaders(s, path);
  return {
    scenarioCount: fields.num("scenarioCount"),
    ...parseScenarioMetricFields(fields),
    byScenario: parseObjectList<EpochScenarioEntry>(
      s,
      "byScenario",
      path,
      "scenarios.byScenario",
      (r) => ({
        scenario: r.str("scenario"),
        ...parseScenarioMetricFields(r),
      }),
    ),
  };
}

export function parsePlansSection(
  raw: unknown,
  path: string,
): EpochPlansMetrics {
  const p = requireObject(raw, `${path} plans`);
  const { num } = rowReaders(p, path);
  return {
    inspected: num("inspected"),
    planned: num("planned"),
    skipped: num("skipped"),
    seqScanQueries: num("seqScanQueries"),
    sortQueries: num("sortQueries"),
    materializeQueries: num("materializeQueries"),
    flagged: parseObjectList(p, "flagged", path, "plans.flagged", (row) => ({
      count: row.num("count"),
      warnings: row.strArr("warnings"),
      sqlPrefix: row.str("sqlPrefix"),
    })),
  };
}

function parseProbeTimingFields({ num, str }: RowReaders) {
  return {
    phase: str("phase"),
    medianWallMs: num("medianWallMs"),
    medianRequests: num("medianRequests"),
    maxConflicts: num("maxConflicts"),
    medianPgStatements: num("medianPgStatements"),
    medianLocalSqlCalls: num("medianLocalSqlCalls"),
  };
}

export function parseReloadSection(
  raw: unknown,
  path: string,
): readonly EpochReloadRow[] {
  return parseSectionRows(raw, path, "reload", (row, { num, str }) => ({
    documents: num("documents"),
    folders: num("folders"),
    reload: str("reload"),
    medianRequests: num("medianRequests"),
    medianSettledMs: num("medianSettledMs"),
    medianApiStatements: num("medianApiStatements"),
    medianClientStatements: num("medianClientStatements"),
    ...optionalReloadBytes(row, path),
  }));
}

export function parseRealtimeSection(
  raw: unknown,
  path: string,
): readonly EpochRealtimeRow[] {
  return parseSectionRows(raw, path, "realtime", (row, { num }) => ({
    size: num("size"),
    pass: requireRealtimePass(row, path),
    medianDurationMs: num("medianDurationMs"),
    medianCpuMs: num("medianCpuMs"),
    statements: num("statements"),
    roundTrips: num("roundTrips"),
    rows: num("rows"),
    bytesReturned: num("bytesReturned"),
  }));
}

export function parseRotationsSection(
  raw: unknown,
  path: string,
): readonly EpochRotationRow[] {
  return parseSectionRows(raw, path, "rotations", (row, fields) => ({
    ...parseProbeTimingFields(fields),
    rotations: fields.num("rotations"),
    depth: fields.num("depth"),
    ...optionalPgBytesReturned(row, path),
  }));
}

export function parseBaselinesSection(
  raw: unknown,
  path: string,
): readonly EpochBaselineRow[] {
  return parseSectionRows(raw, path, "baselines", (_row, fields) => ({
    ...parseProbeTimingFields(fields),
    sizeMiB: fields.num("sizeMiB"),
    race: fields.bool("race"),
    baselineMode: fields.nullableStr("baselineMode"),
    peakRssDeltaMiB: fields.num("peakRssDeltaMiB"),
  }));
}

export function parseHydrationSection(
  raw: unknown,
  path: string,
): readonly EpochHydrationRow[] {
  return parseSectionRows(raw, path, "hydration", (_row, { num }) => ({
    folders: num("folders"),
    documents: num("documents"),
    fanout: num("fanout"),
    latencyMs: num("latencyMs"),
    medianRequests: num("medianRequests"),
    medianSerialRequests: num("medianSerialRequests"),
    medianTotalMs: num("medianTotalMs"),
    medianListMs: num("medianListMs"),
    medianMetadataMs: num("medianMetadataMs"),
    medianResponseBytes: num("medianResponseBytes"),
    medianPgStatements: num("medianPgStatements"),
    medianPgBytesReturned: num("medianPgBytesReturned"),
    medianLocalStatements: num("medianLocalStatements"),
  }));
}
