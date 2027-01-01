import type { PayloadRequestRecord } from "./payloadAudit";

type PayloadByteTotals = {
  readonly requests: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly echoBytes: number;
  readonly redeliveredBytes: number;
  readonly reDownloadedUploadBytes: number;
  readonly manifestCitations: number;
};

export interface FieldByteTotal {
  readonly field: string;
  readonly bytes: number;
}

export interface RoutePayloadSummary extends PayloadByteTotals {
  readonly route: string;
  readonly topRequestFields: readonly FieldByteTotal[];
  readonly topResponseFields: readonly FieldByteTotal[];
}

export interface PanePayloadSummary {
  readonly pane: string;
  readonly requests: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly redeliveredBytes: number;
  readonly reDownloadedUploadBytes: number;
}

export interface ExactHeadReread {
  readonly pane: string;
  readonly route: string;
  readonly principal: string;
  readonly version: string;
  readonly stateHash: string;
  readonly extraReads: number;
}

export interface IssuerStackCount {
  readonly route: string;
  readonly stack: string;
  readonly count: number;
}

export interface PayloadAuditSummary extends PayloadByteTotals {
  readonly exactHeadRereadsCount: number;
  readonly byPane: readonly PanePayloadSummary[];
  readonly byRoute: readonly RoutePayloadSummary[];
  readonly exactHeadRereads: readonly ExactHeadReread[];
  readonly topIssuers: readonly IssuerStackCount[];
}

function isPayloadRequestRecord(value: unknown): value is PayloadRequestRecord {
  if (typeof value !== "object" || value === null) return false;
  return (
    typeof Reflect.get(value, "phase") === "string" &&
    typeof Reflect.get(value, "pane") === "string" &&
    typeof Reflect.get(value, "route") === "string" &&
    typeof Reflect.get(value, "status") === "number" &&
    typeof Reflect.get(value, "requestBytes") === "number" &&
    typeof Reflect.get(value, "responseBytes") === "number"
  );
}

export function parsePayloadAudit(text: string): PayloadRequestRecord[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const value: unknown = JSON.parse(line);
      if (!isPayloadRequestRecord(value)) {
        throw new Error(`Payload audit line ${index + 1} is invalid.`);
      }
      return value;
    });
}

function topFields(
  totals: ReadonlyMap<string, number>,
  limit = 5,
): FieldByteTotal[] {
  return [...totals]
    .map(([field, bytes]) => ({ field, bytes }))
    .sort(
      (a, b) =>
        b.bytes - a.bytes ||
        (a.field < b.field ? -1 : a.field > b.field ? 1 : 0),
    )
    .slice(0, limit);
}

function addFields(
  target: Map<string, number>,
  fields: Readonly<Record<string, number>>,
): void {
  for (const [field, bytes] of Object.entries(fields)) {
    target.set(field, (target.get(field) ?? 0) + bytes);
  }
}

type MutableByteTotals = {
  -readonly [K in keyof PayloadByteTotals]: PayloadByteTotals[K];
};

function emptyByteTotals(): MutableByteTotals {
  return {
    requests: 0,
    requestBytes: 0,
    responseBytes: 0,
    echoBytes: 0,
    redeliveredBytes: 0,
    reDownloadedUploadBytes: 0,
    manifestCitations: 0,
  };
}

function addByteTotals(
  target: MutableByteTotals,
  rec: PayloadRequestRecord,
): void {
  target.requests += 1;
  target.requestBytes += rec.requestBytes;
  target.responseBytes += rec.responseBytes;
  target.echoBytes += rec.echoBytes;
  target.redeliveredBytes += rec.redeliveredBytes;
  target.reDownloadedUploadBytes += rec.reDownloadedUploadBytes;
  target.manifestCitations += rec.knownManifestsCount;
}

function byTotalWireBytesDesc(
  a: { readonly requestBytes: number; readonly responseBytes: number },
  b: { readonly requestBytes: number; readonly responseBytes: number },
): number {
  return b.responseBytes + b.requestBytes - (a.responseBytes + a.requestBytes);
}

function summarizePanes(
  records: readonly PayloadRequestRecord[],
): PanePayloadSummary[] {
  const map = new Map<string, MutableByteTotals>();
  for (const rec of records) {
    const entry = map.get(rec.pane) ?? emptyByteTotals();
    addByteTotals(entry, rec);
    map.set(rec.pane, entry);
  }
  return [...map]
    .map(([pane, stats]) => ({
      pane,
      requests: stats.requests,
      requestBytes: stats.requestBytes,
      responseBytes: stats.responseBytes,
      redeliveredBytes: stats.redeliveredBytes,
      reDownloadedUploadBytes: stats.reDownloadedUploadBytes,
    }))
    .sort(byTotalWireBytesDesc);
}

function summarizeRoutes(
  records: readonly PayloadRequestRecord[],
): RoutePayloadSummary[] {
  const map = new Map<
    string,
    MutableByteTotals & {
      reqFields: Map<string, number>;
      resFields: Map<string, number>;
    }
  >();
  for (const rec of records) {
    const entry = map.get(rec.route) ?? {
      ...emptyByteTotals(),
      reqFields: new Map(),
      resFields: new Map(),
    };
    addByteTotals(entry, rec);
    addFields(entry.reqFields, rec.requestFieldBytes);
    addFields(entry.resFields, rec.responseFieldBytes);
    map.set(rec.route, entry);
  }
  return [...map]
    .map(([route, { reqFields, resFields, ...totals }]) => ({
      route,
      ...totals,
      topRequestFields: topFields(reqFields),
      topResponseFields: topFields(resFields),
    }))
    .sort(byTotalWireBytesDesc);
}

function countRepeated<T extends object>(
  records: readonly PayloadRequestRecord[],
  extract: (rec: PayloadRequestRecord) => readonly [string, T] | null,
): (T & { readonly count: number })[] {
  const counts = new Map<string, T & { count: number }>();
  for (const rec of records) {
    const pair = extract(rec);
    if (!pair) continue;
    const [key, item] = pair;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { ...item, count: 1 });
  }
  return [...counts.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => b.count - a.count);
}

function summarizeHeadRereads(
  records: readonly PayloadRequestRecord[],
): ExactHeadReread[] {
  return countRepeated(records, (rec) => {
    if (!rec.policyHead) return null;
    const key = `${rec.pane}\0${rec.route}\0${rec.policyHead.principal}\0${rec.policyHead.version}\0${rec.policyHead.stateHash}`;
    return [key, { pane: rec.pane, route: rec.route, ...rec.policyHead }];
  }).map(({ count, ...rest }) => ({ ...rest, extraReads: count - 1 }));
}

function summarizeIssuers(
  records: readonly PayloadRequestRecord[],
): IssuerStackCount[] {
  return countRepeated(records, (rec) => {
    if (!rec.issuerStack) return null;
    return [
      `${rec.route}\0${rec.issuerStack}`,
      { route: rec.route, stack: rec.issuerStack },
    ];
  }).slice(0, 15);
}

export function summarizePayloadAudit(
  records: readonly PayloadRequestRecord[],
): PayloadAuditSummary {
  const totals = emptyByteTotals();
  for (const rec of records) addByteTotals(totals, rec);
  const exactHeadRereads = summarizeHeadRereads(records);
  return {
    ...totals,
    exactHeadRereadsCount: exactHeadRereads.reduce(
      (sum, item) => sum + item.extraReads,
      0,
    ),
    byPane: summarizePanes(records),
    byRoute: summarizeRoutes(records),
    exactHeadRereads,
    topIssuers: summarizeIssuers(records),
  };
}
