import { parseProfileCliOptions } from "../profileRunner";
import type { ProfileOptionsFor } from "../profileSummary";

export type CanaryOptions = ProfileOptionsFor<"canaries">;

export const canaryUsage = `Run the app's request-volume canaries and record their request profiles.

bun run perf:canaries [--canary <name>]... [--samples 1..5] [--baseline <report.json>]
                      [--statements [--param-hash]] [--client-statements]
                      [--payload-audit [--stacks]]
bun run perf:canaries --compare <before.json> <after.json>

Finds every packages/app test that profiles its proxied API requests, runs
each file on its own with DUAL_PANE_REQUEST_PROFILE=1 and
DUAL_PANE_REQUEST_PROFILE_DETAIL=1, and saves per-phase request counts, body
bytes and per-endpoint tables under .test_files/performance/, as JSON and as
Markdown. --canary keeps the canaries whose name contains the text. Repeat
each file with --samples, for byte claims. --baseline compares this run with
an earlier report; --compare only compares two saved reports. Relative
report paths resolve from the repository root. --statements also records
every statement the in-process API sends, counts them per phase, and keeps
each file's capture for bun run perf:statements --summarize; --param-hash
adds a hash of each statement's bind values. --payload-audit records per-pane
field byte totals, echoes, redeliveries, uploaded-then-redownloaded bytes,
manifest citations, and exact-head re-reads without storing raw bodies or
tokens; --stacks adds filtered issuer stacks.`;

export function parseCanaryOptions(args: string[]): CanaryOptions | null {
  const parsed = parseProfileCliOptions(args, {
    filterFlag: "canary",
    pluralNoun: "canaries",
  });
  if (!parsed || parsed.mode === "compare") return parsed;
  const { filters, ...rest } = parsed;
  return { ...rest, canaries: filters };
}
