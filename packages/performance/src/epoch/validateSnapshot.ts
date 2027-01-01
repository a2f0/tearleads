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

function parseInventoryPostgres(raw: unknown, path: string) {
  const { num } = rowReaders(
    requireObject(raw, `${path} inventory.postgres`),
    path,
  );
  return {
    tables: num("tables"),
    columns: num("columns"),
    indexes: num("indexes"),
    migrations: num("migrations"),
    duplicateIndexes: num("duplicateIndexes"),
    unreadTables: num("unreadTables"),
    unreadColumns: num("unreadColumns"),
  };
}

function parseInventorySqlite(raw: unknown, path: string) {
  const { num } = rowReaders(
    requireObject(raw, `${path} inventory.sqlite`),
    path,
  );
  return {
    totalTables: num("totalTables"),
    sdkTables: num("sdkTables"),
    appProjectionTables: num("appProjectionTables"),
    columns: num("columns"),
    indexes: num("indexes"),
    duplicateIndexes: num("duplicateIndexes"),
    unreadTables: num("unreadTables"),
    unreadColumns: num("unreadColumns"),
  };
}

export function parseInventorySection(
  raw: unknown,
  path: string,
): EpochInventoryMetrics {
  const inv = requireObject(raw, `${path} inventory`);
  const oa = rowReaders(
    requireObject(Reflect.get(inv, "openapi"), `${path} inventory.openapi`),
    path,
  );
  const ca = rowReaders(
    requireObject(Reflect.get(inv, "canaries"), `${path} inventory.canaries`),
    path,
  );
  return {
    postgres: parseInventoryPostgres(Reflect.get(inv, "postgres"), path),
    sqlite: parseInventorySqlite(Reflect.get(inv, "sqlite"), path),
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

function parseCanaryEntry(
  raw: unknown,
  path: string,
  idx: number,
): EpochCanaryEntry {
  const { num, opt, str } = rowReaders(
    requireObject(raw, `${path} canaries.byCanary[${idx}]`),
    path,
  );
  return {
    canary: str("canary"),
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

function parseTopApiRoutes(c: Record<string, unknown>, path: string) {
  return requireArray(c, "topApiRoutes", path).map((r, i) => {
    const { num, opt, str } = rowReaders(
      requireObject(r, `${path} topApiRoutes[${i}]`),
      path,
    );
    return {
      route: str("route"),
      requests: num("requests"),
      statements: num("statements"),
      txStatements: num("txStatements"),
      lockHoldStatements: num("lockHoldStatements"),
      pureReadRepeats: opt("pureReadRepeats"),
    };
  });
}

function parseTopClientQueries(c: Record<string, unknown>, path: string) {
  return requireArray(c, "topClientQueries", path).map((r, i) => {
    const { num, str } = rowReaders(
      requireObject(r, `${path} topClientQueries[${i}]`),
      path,
    );
    return {
      sql: str("sql"),
      count: num("count"),
      durationMs: num("durationMs"),
    };
  });
}

export function parseCanariesSection(
  raw: unknown,
  path: string,
): EpochCanariesMetrics {
  const c = requireObject(raw, `${path} canaries`);
  const { num, opt } = rowReaders(c, path);
  return {
    canaryCount: num("canaryCount"),
    wallMs: num("wallMs"),
    requests: opt("requests"),
    requestBytes: opt("requestBytes"),
    responseBytes: opt("responseBytes"),
    redundantBytes: opt("redundantBytes"),
    echoBytes: opt("echoBytes"),
    redeliveredBytes: opt("redeliveredBytes"),
    reDownloadedUploadBytes: opt("reDownloadedUploadBytes"),
    exactHeadRereads: opt("exactHeadRereads"),
    manifestCitations: opt("manifestCitations"),
    wsHints: num("wsHints"),
    apiStatements: opt("apiStatements"),
    apiTxStatements: opt("apiTxStatements"),
    apiLockHoldStatements: opt("apiLockHoldStatements"),
    apiSameKeyRepeats: opt("apiSameKeyRepeats"),
    apiPureReadRepeats: opt("apiPureReadRepeats"),
    clientSqlStatements: opt("clientSqlStatements"),
    clientSqlInLock: opt("clientSqlInLock"),
    clientSqlDurationMs: opt("clientSqlDurationMs"),
    clientSqlMutations: opt("clientSqlMutations"),
    clientSqlTxControls: opt("clientSqlTxControls"),
    clientSqlMaxHoldMs: opt("clientSqlMaxHoldMs"),
    clientSqlMaxWaitMs: opt("clientSqlMaxWaitMs"),
    topApiRoutes: parseTopApiRoutes(c, path),
    topClientQueries: parseTopClientQueries(c, path),
    byCanary: requireArray(c, "byCanary", path).map((r, i) =>
      parseCanaryEntry(r, path, i),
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

function parseScenarioEntry(
  raw: unknown,
  path: string,
  idx: number,
): EpochScenarioEntry {
  const fields = rowReaders(
    requireObject(raw, `${path} scenarios.byScenario[${idx}]`),
    path,
  );
  return {
    scenario: fields.str("scenario"),
    ...parseScenarioMetricFields(fields),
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
    byScenario: requireArray(s, "byScenario", path).map((r, i) =>
      parseScenarioEntry(r, path, i),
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
    flagged: requireArray(p, "flagged", path).map((r, i) => {
      const row = rowReaders(
        requireObject(r, `${path} plans.flagged[${i}]`),
        path,
      );
      return {
        count: row.num("count"),
        warnings: row.strArr("warnings"),
        sqlPrefix: row.str("sqlPrefix"),
      };
    }),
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
  return parseSectionRows(raw, path, "rotations", (row, { num, str }) => ({
    phase: str("phase"),
    rotations: num("rotations"),
    depth: num("depth"),
    medianWallMs: num("medianWallMs"),
    medianRequests: num("medianRequests"),
    maxConflicts: num("maxConflicts"),
    medianPgStatements: num("medianPgStatements"),
    medianLocalSqlCalls: num("medianLocalSqlCalls"),
    ...optionalPgBytesReturned(row, path),
  }));
}

export function parseBaselinesSection(
  raw: unknown,
  path: string,
): readonly EpochBaselineRow[] {
  return parseSectionRows(
    raw,
    path,
    "baselines",
    (_row, { bool, nullableStr, num, str }) => ({
      phase: str("phase"),
      sizeMiB: num("sizeMiB"),
      race: bool("race"),
      baselineMode: nullableStr("baselineMode"),
      medianWallMs: num("medianWallMs"),
      medianRequests: num("medianRequests"),
      maxConflicts: num("maxConflicts"),
      medianPgStatements: num("medianPgStatements"),
      medianLocalSqlCalls: num("medianLocalSqlCalls"),
      peakRssDeltaMiB: num("peakRssDeltaMiB"),
    }),
  );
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
