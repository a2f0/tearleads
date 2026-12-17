/**
 * Builds the Lean proof package in formal/lean, re-checks its compiled
 * artifacts with the standalone paranoid kernel checker
 * (`leanchecker-paranoid`), and regenerates the Lean vector fixtures
 * (`formal/lean/vectors/transparency.json`, `access.json`,
 * `backup_anchors.json`, `sync_adoption.json`, and `sync_http_slots.json`) from
 * their vector exporters. `--check` verifies every committed fixture matches
 * instead of writing it. The replay
 * suites drive these fixtures through the Rust core and `@tearleads/crypto`
 * production verifiers.
 */

import { join } from "node:path";
import { checkRoot } from "../lib/checkRoot";
import {
  checkProofEscapes,
  LEAN_PROJECT,
  resolveLeanTools,
  runLake,
  runLeanChecker,
} from "./leanTools";

interface VectorTarget {
  readonly executable: string;
  readonly fixturePath: string;
}

const VECTOR_TARGETS: readonly VectorTarget[] = [
  {
    executable: "transparency-vectors",
    fixturePath: `${LEAN_PROJECT}/vectors/transparency.json`,
  },
  {
    executable: "access-vectors",
    fixturePath: `${LEAN_PROJECT}/vectors/access.json`,
  },
  {
    executable: "backup-anchor-vectors",
    fixturePath: `${LEAN_PROJECT}/vectors/backup_anchors.json`,
  },
  {
    executable: "sync-adoption-vectors",
    fixturePath: `${LEAN_PROJECT}/vectors/sync_adoption.json`,
  },
  {
    executable: "sync-http-slot-vectors",
    fixturePath: `${LEAN_PROJECT}/vectors/sync_http_slots.json`,
  },
];

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

const arguments_ = process.argv.slice(2);
if (
  arguments_.length > 1 ||
  (arguments_.length === 1 && arguments_[0] !== "--check")
) {
  fail("Usage: bun scripts/protocol/generateProtocolProofVectors.ts [--check]");
}

const root = checkRoot();
const tools = resolveLeanTools(root);
checkProofEscapes(root);

const build = runLake(root, tools, ["build", "--wfail"]);
if (!build.ok) {
  fail(`lake build failed:\n${build.output}`);
}

const kernelCheck = runLeanChecker(root, tools, "Tearleads");
if (!kernelCheck.ok) {
  fail(`leanchecker-paranoid failed:\n${kernelCheck.output}`);
}

const checkOnly = arguments_[0] === "--check";
const verifiedPaths: string[] = [];

for (const target of VECTOR_TARGETS) {
  const exported = runLake(root, tools, ["exe", target.executable]);
  if (!exported.ok) {
    fail(
      `the vector exporter \`${target.executable}\` failed:\n${exported.output}`,
    );
  }

  const fixtureFile = Bun.file(join(root, target.fixturePath));
  if (checkOnly) {
    const actual = (await fixtureFile.exists())
      ? await fixtureFile.text()
      : null;
    if (actual !== exported.stdout) {
      fail(
        `${target.fixturePath} is stale; run \`bun run generate:protocol-proof-vectors\` and commit the result.`,
      );
    }
    verifiedPaths.push(target.fixturePath);
  } else {
    await Bun.write(fixtureFile, exported.stdout);
    console.log(`Wrote ${target.fixturePath}.`);
  }
}

if (checkOnly) {
  console.log(
    `Lean proofs build, pass leanchecker-paranoid, and ${verifiedPaths.join(", ")} are current.`,
  );
}
