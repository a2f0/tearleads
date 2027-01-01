import {
  escapeMarkdownCell as cell,
  profileIntegers as integers,
  formatMarkdownTable as table,
} from "../profileMarkdown";
import type {
  FieldByteTotal,
  PayloadAuditSummary,
} from "./payloadAuditSummary";

function pct(part: number, total: number): string {
  if (total === 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function formatFields(fields: readonly FieldByteTotal[]): string {
  if (fields.length === 0) return "";
  return fields
    .slice(0, 3)
    .map((entry) => `\`${entry.field}\` (${integers.format(entry.bytes)} B)`)
    .join(", ");
}

function titledTable(
  heading: string,
  header: string[],
  rows: string[][],
  numeric?: boolean[],
): string[] {
  if (rows.length === 0) return [];
  return ["", `### ${heading}`, "", ...table(header, rows, numeric)];
}

function payloadTables(summary: PayloadAuditSummary): string[] {
  return [
    ...titledTable(
      "Payload by pane",
      [
        "Pane",
        "Reqs",
        "Req B",
        "Resp B",
        "Redelivered B",
        "Re-downloaded upload B",
      ],
      summary.byPane.map((pane) => [
        `\`${pane.pane}\``,
        integers.format(pane.requests),
        integers.format(pane.requestBytes),
        integers.format(pane.responseBytes),
        integers.format(pane.redeliveredBytes),
        integers.format(pane.reDownloadedUploadBytes),
      ]),
    ),
    ...titledTable(
      "Payload by route",
      [
        "Route",
        "Reqs",
        "Req B",
        "Resp B",
        "Echo B",
        "Redeliv B",
        "Re-dl upload B",
        "Citations",
        "Top response fields",
      ],
      summary.byRoute
        .slice(0, 20)
        .map((route) => [
          `\`${cell(route.route)}\``,
          integers.format(route.requests),
          integers.format(route.requestBytes),
          integers.format(route.responseBytes),
          integers.format(route.echoBytes),
          integers.format(route.redeliveredBytes),
          integers.format(route.reDownloadedUploadBytes),
          integers.format(route.manifestCitations),
          formatFields(route.topResponseFields),
        ]),
      [false, true, true, true, true, true, true, true, false],
    ),
    ...titledTable(
      "Exact-head re-reads",
      ["Pane", "Route", "Principal", "Version", "State hash", "Extra reads"],
      summary.exactHeadRereads
        .slice(0, 20)
        .map((item) => [
          `\`${item.pane}\``,
          `\`${cell(item.route)}\``,
          `\`${cell(item.principal)}\``,
          cell(item.version),
          `\`${item.stateHash}\``,
          integers.format(item.extraReads),
        ]),
      [false, false, false, false, false, true],
    ),
    ...titledTable(
      "Repeated issuer stacks",
      ["Count", "Route", "Stack"],
      summary.topIssuers.map((item) => [
        integers.format(item.count),
        `\`${cell(item.route)}\``,
        `\`${cell(item.stack)}\``,
      ]),
      [true, false, false],
    ),
  ];
}

/** Formats one canary or combined payload audit summary as Markdown. */
export function formatPayloadAuditMarkdown(
  heading: string,
  summary: PayloadAuditSummary,
): string[] {
  const wasteBytes =
    summary.echoBytes +
    summary.redeliveredBytes +
    summary.reDownloadedUploadBytes;
  return [
    "",
    `## ${heading}`,
    "",
    `${integers.format(summary.requests)} requests, ` +
      `${integers.format(summary.requestBytes)} B sent, ` +
      `${integers.format(summary.responseBytes)} B received. ` +
      `Tracked wire repeat/echo: ${integers.format(wasteBytes)} B (${pct(wasteBytes, summary.responseBytes)} of responses: ` +
      `${integers.format(summary.echoBytes)} B echo, ` +
      `${integers.format(summary.redeliveredBytes)} B redelivered, ` +
      `${integers.format(summary.reDownloadedUploadBytes)} B uploaded-then-redownloaded). ` +
      `Manifest citations: ${integers.format(summary.manifestCitations)}; ` +
      `exact-head re-reads: ${integers.format(summary.exactHeadRereadsCount)}.`,
    ...payloadTables(summary),
  ];
}
