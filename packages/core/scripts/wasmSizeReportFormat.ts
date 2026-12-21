import type { WasmSizeDiff, WasmSizeReport } from "./wasmBinaryInspect";

export interface StrippedSizeSummary {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly headroomGzipBytes: number;
}

function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) {
    return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString("en-US")} B)`;
  }
  return `${sign}${(abs / 1024).toFixed(1)} KiB (${bytes.toLocaleString("en-US")} B)`;
}

function formatSignedBytes(delta: number): string {
  return `${delta >= 0 ? "+" : ""}${delta.toLocaleString("en-US")} B`;
}

export function formatWasmSizeTextReport(
  report: WasmSizeReport,
  sourcePath: string,
  stripped?: StrippedSizeSummary,
  diff?: WasmSizeDiff,
): string {
  const gzipLine = stripped
    ? `Gzip (with names): ${formatBytes(report.gzipBytes)}`
    : `Gzip:     ${formatBytes(report.gzipBytes)} / budget ${report.budgetGzipBytes.toLocaleString("en-US")} B (headroom ${formatSignedBytes(report.headroomGzipBytes)})`;
  const lines: string[] = [
    `WASM Size Profile: ${sourcePath}`,
    `Raw:      ${formatBytes(report.rawBytes)}`,
    gzipLine,
    ...(stripped
      ? [
          `Stripped: ${formatBytes(stripped.rawBytes)} raw, ${formatBytes(stripped.gzipBytes)} gzip / budget ${report.budgetGzipBytes.toLocaleString("en-US")} B (headroom ${formatSignedBytes(stripped.headroomGzipBytes)})`,
        ]
      : []),
    `Code:     ${formatBytes(report.codeBytes)} across ${report.definedFunctions} defined functions (${report.importedFunctions} imported)`,
    `Symbols:  ${report.hasNameSection ? "present (custom name section)" : "stripped (re-run with --symbols for crate/function attribution)"}`,
    "",
    "Sections:",
    "| Section | Bytes | % Raw |",
    "| --- | ---: | ---: |",
    ...report.sections.map(
      (section) =>
        `| ${section.name} | ${section.bytes.toLocaleString("en-US")} | ${section.pctOfRaw.toFixed(2)}% |`,
    ),
    "",
    "Top crate/module groups (code section):",
    "| Crate / Module | Functions | Bytes | Gzip | % Code |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...report.crateGroups
      .slice(0, 20)
      .map(
        (group) =>
          `| ${group.crateGroup} | ${group.functionCount} | ${group.bytes.toLocaleString("en-US")} | ${group.gzipBytes.toLocaleString("en-US")} | ${group.pctOfCode.toFixed(2)}% |`,
      ),
    "",
    `Top ${report.topFunctions.length} functions (code section):`,
    "| Bytes | % Code | Crate / Module | Function |",
    "| ---: | ---: | --- | --- |",
    ...report.topFunctions.map(
      (fn) =>
        `| ${fn.bytes.toLocaleString("en-US")} | ${fn.pctOfCode.toFixed(2)}% | ${fn.crateGroup} | ${fn.name} |`,
    ),
  ];

  if (diff) {
    lines.push(
      "",
      `Diff vs baseline: raw ${formatSignedBytes(diff.rawDeltaBytes)}, gzip ${formatSignedBytes(diff.gzipDeltaBytes)}, code ${formatSignedBytes(diff.codeDeltaBytes)}`,
      "| Crate / Module | Base (B) | Current (B) | Delta (B) |",
      "| --- | ---: | ---: | ---: |",
      ...diff.crateGroups.map(
        (entry) =>
          `| ${entry.key} | ${entry.baseBytes.toLocaleString("en-US")} | ${entry.currentBytes.toLocaleString("en-US")} | ${formatSignedBytes(entry.deltaBytes)} |`,
      ),
      ...(diff.topFunctionDeltas.length > 0
        ? [
            "",
            "Top function deltas (captured top-N):",
            "| Function | Base (B) | Current (B) | Delta (B) |",
            "| --- | ---: | ---: | ---: |",
            ...diff.topFunctionDeltas.map(
              (entry) =>
                `| ${entry.key} | ${entry.baseBytes.toLocaleString("en-US")} | ${entry.currentBytes.toLocaleString("en-US")} | ${formatSignedBytes(entry.deltaBytes)} |`,
            ),
          ]
        : []),
    );
  }
  return lines.join("\n");
}

export function parseWasmBaselineReport(
  rawJson: string,
  path: string,
): WasmSizeReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `Invalid JSON in baseline report ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const candidate =
    typeof parsed === "object" && parsed !== null && "report" in parsed
      ? (parsed as { readonly report: unknown }).report
      : parsed;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !("rawBytes" in candidate) ||
    !("gzipBytes" in candidate) ||
    !("codeBytes" in candidate) ||
    !("sections" in candidate) ||
    !Array.isArray(candidate.sections) ||
    !("crateGroups" in candidate) ||
    !Array.isArray(candidate.crateGroups) ||
    !("topFunctions" in candidate) ||
    !Array.isArray(candidate.topFunctions)
  ) {
    throw new Error(
      `Baseline file ${path} is not a valid WasmSizeReport JSON (expected output from --out or --json)`,
    );
  }
  return candidate as WasmSizeReport;
}
