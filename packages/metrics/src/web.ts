/**
 * Site origin, escaping, formatting, and crawler/header helpers for
 * metrics.tearleads.com and metrics-staging.tearleads.com.
 */

export const SITE_NAME = "Tearleads Metrics";
export const PRODUCTION_ORIGIN = "https://metrics.tearleads.com";
export const WEBSITE_ORIGIN = "https://tearleads.com";
export const GITHUB_REPO_URL = "https://github.com/a2f0/tearleads";

export type DeployEnvironment = "production" | "staging" | undefined;

export function parseDeployEnvironment(
  value: string | undefined,
): DeployEnvironment {
  if (!value || value === "") return undefined;
  if (value === "production" || value === "staging") return value;
  throw new Error(
    `PUBLIC_ENVIRONMENT must be production or staging, not ${value}`,
  );
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeXml(value: string): string {
  return escapeHtml(value).replaceAll("'", "&apos;");
}

/** JSON safe inside an inline <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });
}

function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  if (abs >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (abs >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${formatNumber(bytes)} B`;
}

/** Format byte sizes using binary units (`MiB` / `KiB` / `B`) for WASM assets. */
export function formatBinaryBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${formatNumber(bytes)} B`;
}

function formatDurationMs(ms: number): string {
  if (Math.abs(ms) >= 1_000) return `${(ms / 1_000).toFixed(2)} s`;
  return `${formatNumber(Number(ms.toFixed(1)))} ms`;
}

export function formatMetricValue(value: number, unit: string): string {
  if (unit === "B") return formatBytes(value);
  if (unit === "ms") return formatDurationMs(value);
  return `${formatNumber(value)} ${unit}`;
}

export function formatSignedPercent(pct: number): string {
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.05) return "0%";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatAgentEffort(
  agent: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (agent && effort) return `${agent} (${effort})`;
  if (agent) return agent;
  if (effort) return `effort: ${effort}`;
  return undefined;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** The latest of some ISO timestamps, which sort as text. */
export function latestIso(first: string, ...rest: readonly string[]): string {
  let latest = first;
  for (const iso of rest) {
    if (iso > latest) latest = iso;
  }
  return latest;
}

export function formatIsoDate(iso: string): string {
  const dayPart = iso.slice(0, 10);
  const year = dayPart.slice(0, 4);
  const monthIndex = Number(dayPart.slice(5, 7)) - 1;
  const day = Number(dayPart.slice(8, 10));
  const month = SHORT_MONTHS[monthIndex] ?? dayPart.slice(5, 7);
  return `${month} ${day}, ${year}`;
}

export function robotsTxt(isProduction: boolean): string {
  const rules = "User-agent: *\nAllow: /\n";
  return isProduction
    ? `${rules}\nSitemap: ${PRODUCTION_ORIGIN}/sitemap.xml\n`
    : rules;
}

export function sitemapXml(lastModifiedIso: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${PRODUCTION_ORIGIN}/</loc><lastmod>${escapeXml(lastModifiedIso)}</lastmod></url>`,
    "</urlset>",
    "",
  ].join("\n");
}

export const STAGING_ROBOTS_HEADER = "X-Robots-Tag: noindex, nofollow";

export function buildHeaders(environment: DeployEnvironment): string {
  const lines = [
    "# HTML and generated icons revalidate on every visit.",
    "/*",
    "  Cache-Control: public, no-cache, must-revalidate",
  ];
  if (environment === "staging") {
    lines.push(`  ${STAGING_ROBOTS_HEADER}`);
  }
  lines.push(
    "",
    "# Machine-readable JSON dataset exports.",
    "/data/*",
    "  ! Cache-Control",
    "  Content-Type: application/json; charset=utf-8",
    "  Cache-Control: public, max-age=300, must-revalidate",
    "  Access-Control-Allow-Origin: *",
    "",
    "# Self-hosted SVG status badges.",
    "/badges/*",
    "  ! Cache-Control",
    "  Content-Type: image/svg+xml",
    "  Cache-Control: public, max-age=300, must-revalidate",
    "  Access-Control-Allow-Origin: *",
    "",
  );
  return lines.join("\n");
}
