/**
 * Renders the code-line change of every merged cleanup pass: each
 * `deslopify-refactor` pull request and `greenfield-reset` scrub recorded in
 * `packages/metrics/data/codebaseLines.json`.
 */

import type { CleanupPass, CleanupPassKind, CodeTotals } from "./codebaseLines";
import {
  escapeHtml,
  formatIsoDate,
  formatNumber,
  GITHUB_REPO_URL,
} from "./web";

const KIND_LABELS: Readonly<Record<CleanupPassKind, string>> = {
  deslop: "De-slop",
  greenfield: "Greenfield",
};

function totalCode(totals: CodeTotals): number {
  return totals.source.code + totals.test.code;
}

function totalFiles(totals: CodeTotals): number {
  return totals.source.files + totals.test.files;
}

function formatSignedCount(value: number): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "−"}${formatNumber(Math.abs(value))}`;
}

function deltaCell(value: number): string {
  const tone =
    value < 0 ? "badge-good" : value > 0 ? "badge-bad" : "badge-neutral";
  return `<td class="num"><span class="badge ${tone}">${escapeHtml(formatSignedCount(value))}</span></td>`;
}

function formatPassAgent(pass: CleanupPass): string {
  if (pass.agent && pass.effort) return `${pass.agent} (${pass.effort})`;
  if (pass.agent) return pass.agent;
  if (pass.effort) return `effort: ${pass.effort}`;
  return "—";
}

function renderPassRow(pass: CleanupPass): string {
  const title = pass.subject.replace(/ \(#\d+\)$/u, "");
  return [
    "<tr>",
    `<td>${escapeHtml(formatIsoDate(pass.date))}</td>`,
    `<td>${escapeHtml(KIND_LABELS[pass.kind])}</td>`,
    `<td><a href="${GITHUB_REPO_URL}/pull/${pass.pr}">#${pass.pr}</a> ${escapeHtml(title)}</td>`,
    `<td>${escapeHtml(formatPassAgent(pass))}</td>`,
    deltaCell(pass.after.source.code - pass.before.source.code),
    deltaCell(pass.after.test.code - pass.before.test.code),
    deltaCell(totalFiles(pass.after) - totalFiles(pass.before)),
    `<td class="num">${escapeHtml(formatNumber(totalCode(pass.after)))}</td>`,
    "</tr>",
  ].join("");
}

function netChange(
  passes: readonly CleanupPass[],
  kind: CleanupPassKind,
): string {
  const ofKind = passes.filter((pass) => pass.kind === kind);
  const net = ofKind.reduce(
    (sum, pass) => sum + totalCode(pass.after) - totalCode(pass.before),
    0,
  );
  const noun = ofKind.length === 1 ? "pass" : "passes";
  return `${KIND_LABELS[kind]}: ${ofKind.length} ${noun}, ${formatSignedCount(net)} code lines`;
}

export function renderCleanupPasses(passes: readonly CleanupPass[]): string {
  const head = `<div class="panel-head"><div><h3>Cleanup passes</h3><p class="muted">Code lines before and after each merged <code>deslopify-refactor</code> and <code>greenfield-reset</code> pull request, measured at its parent and its squash commit with the same rules.</p></div></div>`;
  if (passes.length === 0) {
    return `<section class="panel" id="cb-cleanup-passes">${head}<p class="muted">No cleanup passes recorded yet.</p></section>`;
  }
  const summary = (["deslop", "greenfield"] as const)
    .map((kind) => netChange(passes, kind))
    .join(" · ");
  const rows = [...passes].reverse().map(renderPassRow).join("\n");
  return [
    `<section class="panel" id="cb-cleanup-passes">${head}`,
    `<p class="muted">${escapeHtml(summary)}</p>`,
    `<div class="scroll-box"><table class="data-table"><thead><tr><th>Merged</th><th>Kind</th><th>Pull request</th><th>Agent</th><th class="num">Source Δ</th><th class="num">Test Δ</th><th class="num">Files Δ</th><th class="num">Code after</th></tr></thead><tbody>${rows}</tbody></table></div>`,
    "</section>",
  ].join("\n");
}
