#!/usr/bin/env bun
// Check for available provider major version upgrades across all stacks and
// modules.
//
// Parses required_providers blocks from versions.tf files, queries the
// Terraform registry for the latest stable version, and reports when a newer
// major version exists outside the current constraint. Exits 2 when one does.
//
// No credentials required: this is a read-only registry check.
//
// Environment toggles:
//   ONLY_TIER=<tier>   Only check stacks in a specific tier (staging|prod)
//   INCLUDE_MODULES=1  Also check module versions.tf files (default: stacks only)

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface ProviderConstraint {
  readonly constraint: string;
  readonly source: string;
}

const terraformRoot = resolve(import.meta.dir, "..");
const registryUrl = "https://registry.terraform.io/v1/providers";
const preReleaseTags = ["alpha", "beta", "rc", "dev"];

function log(message: string) {
  console.log(`checkProviderVersions: ${message}`);
}

function childDirectories(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function versionsFiles(): string[] {
  const { INCLUDE_MODULES: includeModules, ONLY_TIER: onlyTier } = process.env;
  const stacksRoot = join(terraformRoot, "stacks");
  const directories = childDirectories(stacksRoot)
    .filter((tier) => !onlyTier || tier === onlyTier)
    .flatMap((tier) =>
      childDirectories(join(stacksRoot, tier)).map((stack) =>
        join(stacksRoot, tier, stack),
      ),
    );
  if (includeModules === "1") {
    const modulesRoot = join(terraformRoot, "modules");
    for (const module of childDirectories(modulesRoot)) {
      directories.push(join(modulesRoot, module));
    }
  }
  return directories
    .map((directory) => join(directory, "versions.tf"))
    .filter((path) => existsSync(path));
}

// Returns the body of the first required_providers block, found by counting
// braces from its opening brace.
function requiredProvidersBlock(content: string): string {
  const start = content.indexOf("required_providers");
  const open = start === -1 ? -1 : content.indexOf("{", start);
  if (open === -1) {
    return "";
  }
  let depth = 0;
  for (let index = open; index < content.length; index += 1) {
    if (content[index] === "{") {
      depth += 1;
    } else if (content[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return content.slice(open + 1, index);
      }
    }
  }
  return content.slice(open + 1);
}

function parseProviders(content: string): ProviderConstraint[] {
  const block = requiredProvidersBlock(content);
  const sources = [...block.matchAll(/source\s*=\s*"([^"]+)"/g)];
  const versions = [...block.matchAll(/version\s*=\s*"([^"]+)"/g)];
  const providers: ProviderConstraint[] = [];
  for (const [index, sourceMatch] of sources.entries()) {
    const source = sourceMatch[1];
    const version = versions[index]?.[1];
    if (source && version) {
      const constraint = version.split(",")[0]?.trim() ?? "";
      providers.push({ constraint, source });
    }
  }
  return providers;
}

function isPreRelease(version: string): boolean {
  return preReleaseTags.some((tag) => version.includes(tag));
}

async function latestStableVersion(source: string): Promise<string> {
  try {
    const response = await fetch(`${registryUrl}/${source}`);
    if (!response.ok) {
      return "";
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) {
      return "";
    }
    const version =
      "version" in body && typeof body.version === "string" ? body.version : "";
    if (!isPreRelease(version)) {
      return version;
    }
    const versions =
      "versions" in body && Array.isArray(body.versions) ? body.versions : [];
    const stable = versions
      .filter((candidate): candidate is string => typeof candidate === "string")
      .findLast((candidate) => !isPreRelease(candidate));
    return stable ?? version;
  } catch {
    return "";
  }
}

function majorVersion(version: string): number {
  return Number.parseInt(version.split(".")[0] ?? "", 10);
}

// Supports "~> X.Y", ">= X.Y", and "~> X.Y.Z" constraints.
function constraintMajor(constraint: string): number {
  return majorVersion(constraint.split(" ").at(-1) ?? "");
}

function row(
  provider: string,
  constraint: string,
  latest: string,
  status: string,
) {
  console.log(
    `${provider.padEnd(30)} ${constraint.padEnd(15)} ${latest.padEnd(15)} ${status}`,
  );
}

async function main(): Promise<number> {
  log("scanning versions.tf files...");
  console.log("");

  // Keep the first constraint seen for each provider.
  const providers = new Map<string, string>();
  for (const path of versionsFiles()) {
    for (const { constraint, source } of parseProviders(
      readFileSync(path, "utf8"),
    )) {
      if (!providers.has(source)) {
        providers.set(source, constraint);
      }
    }
  }

  row("PROVIDER", "CONSTRAINT", "LATEST", "STATUS");
  row("--------", "----------", "------", "------");
  let hasGap = false;
  const sources = [...providers.keys()].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  for (const source of sources) {
    const constraint = providers.get(source) ?? "";
    const latest = await latestStableVersion(source);
    if (!latest) {
      row(source, constraint, "?", "registry error");
    } else if (majorVersion(latest) > constraintMajor(constraint)) {
      row(source, constraint, latest, "MAJOR UPGRADE AVAILABLE");
      hasGap = true;
    } else {
      row(source, constraint, latest, "current");
    }
  }

  console.log("");
  if (hasGap) {
    log(
      "major version upgrades are available. Update version constraints in versions.tf to adopt.",
    );
    return 2;
  }
  log("all providers are on the latest major version.");
  return 0;
}

process.exitCode = await main();
