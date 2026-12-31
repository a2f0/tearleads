/**
 * Tables for the Code Health view: the latest duplication ratchet by
 * directory, sampled workspace topology, and the sampled client footprint.
 */

import {
  escapeHtml,
  formatIsoDate,
  formatNumber,
  GITHUB_REPO_URL,
} from "../web";
import type {
  AnalysisSample,
  ByteSize,
  CodeHealthDay,
  FootprintSample,
  PackageCount,
  SampleCadence,
} from "./codeHealthTypes";

/** Rows shown for sampled series, newest first. */
const SAMPLE_ROWS = 12;

function table(
  id: string,
  title: string,
  note: string,
  head: readonly string[],
  rows: readonly string[],
): string {
  const headCells = head
    .map(
      (cell, index) =>
        `<th${index === 0 ? "" : ' class="num"'}>${escapeHtml(cell)}</th>`,
    )
    .join("");
  const body =
    rows.length === 0
      ? `<tr><td colspan="${head.length}" class="muted">No samples yet.</td></tr>`
      : rows.join("\n");
  return `<section class="panel" id="${id}"><div class="panel-head"><div><h3>${escapeHtml(title)}</h3><p class="muted">${note}</p></div></div><div class="scroll-box"><table class="data-table"><thead><tr>${headCells}</tr></thead><tbody>${body}</tbody></table></div></section>`;
}

function numberCell(value: number | null | undefined): string {
  return `<td class="num">${value === null || value === undefined ? "—" : escapeHtml(formatNumber(value))}</td>`;
}

function revisionCell(date: string, revision: string): string {
  return `<td><a href="${GITHUB_REPO_URL}/commit/${encodeURIComponent(revision)}">${escapeHtml(formatIsoDate(date))}</a></td>`;
}

export function renderDuplicationTable(day: CodeHealthDay): string {
  const rows = (day.duplication?.top ?? []).map(
    (entry) =>
      `<tr><td><code>${escapeHtml(entry.directory)}</code></td>${numberCell(entry.lines)}</tr>`,
  );
  return table(
    "health-duplication",
    "Most duplicated directories",
    `Largest entries in <code>scripts/checks/duplicationBaseline.json</code> on ${escapeHtml(formatIsoDate(day.date))}; <code>bun run lint:duplication</code> fails when a directory grows past its entry.`,
    ["Directory", "Duplicated lines"],
    rows,
  );
}

function packageCell(entry: PackageCount | null): string {
  return entry
    ? `<td class="num"><code>${escapeHtml(entry.package)}</code> ${escapeHtml(formatNumber(entry.count))}</td>`
    : `<td class="num">—</td>`;
}

function newestFirst<T>(samples: readonly T[]): T[] {
  return samples.slice(-SAMPLE_ROWS).reverse();
}

export function renderDependencyTable(
  samples: readonly AnalysisSample[],
  cadence: SampleCadence,
): string {
  const rows = newestFirst(samples).map((sample) => {
    const deps = sample.dependencies;
    return `<tr>${revisionCell(sample.date, sample.revision)}${numberCell(deps?.modules)}${numberCell(deps?.packages)}${numberCell(deps?.subsystems)}${numberCell(deps?.crossPackageEdges)}${packageCell(deps?.maxFanIn ?? null)}${packageCell(deps?.maxFanOut ?? null)}</tr>`;
  });
  return table(
    "health-dependencies",
    "Workspace dependency topology",
    `From each sampled commit's own <code>bun run report:dependencies:json</code> (dependency-cruiser), sampled ${escapeHtml(cadence)}; — where that commit had no such script. Fan-in and fan-out count distinct workspace packages.`,
    [
      "Commit day",
      "Modules",
      "Packages",
      "Subsystems",
      "Cross-package edges",
      "Max fan-in",
      "Max fan-out",
    ],
    rows,
  );
}

function formatGzipBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

function sizeCell(size: ByteSize | null): string {
  if (!size) return `<td class="num">—</td>`;
  return `<td class="num" title="${escapeHtml(`${formatNumber(size.raw)} bytes raw`)}">${escapeHtml(formatGzipBytes(size.gzip))}</td>`;
}

export function renderFootprintTable(
  samples: readonly FootprintSample[],
  cadence: SampleCadence,
): string {
  const rows = newestFirst(samples).map(
    (sample) =>
      `<tr>${revisionCell(sample.date, sample.revision)}${sizeCell(sample.coreWasm)}${sizeCell(sample.engineWasm)}${sizeCell(sample.sqliteWasm)}${sizeCell(sample.webJs)}${sizeCell(sample.webCss)}</tr>`,
  );
  return table(
    "health-footprint",
    "Client footprint (gzip)",
    `Built at each sampled commit (${escapeHtml(cadence)}, plus the latest commit day); hover a size for raw bytes. — where the commit had no such asset or its build failed.`,
    [
      "Commit day",
      "tearleads_wasm_bg.wasm",
      "tearleads_engine_wasm.wasm",
      "sqlite3.wasm",
      "app-web JS",
      "app-web CSS",
    ],
    rows,
  );
}
