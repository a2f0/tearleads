import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "./buildPackage";
import { writeHistorySmoke } from "./packageHistorySmoke";

// Installs the packed package into a fresh project, outside this workspace,
// and uses it there: proof that what npm receives works on its own (module
// resolution under Bun and Node, declarations under bundler and nodenext
// resolution, and a browser bundle) before anyone publishes it.
const workDir = mkdtempSync(join(tmpdir(), "client-sdk-smoke-"));

// The consumer typechecks with the TypeScript the workspace pins.
const { devDependencies }: { devDependencies: { typescript: string } } =
  JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "..", "..", "package.json"),
      "utf8",
    ),
  );

function run(command: string[], cwd: string) {
  const [executable, ...args] = command;
  if (!executable) {
    throw new Error("empty command");
  }
  const result = spawnSync(executable, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command.join(" ")} exited with ${result.status}`);
  }
}

const smokeTest = `import { expect, test } from "bun:test";
import {
  createDocumentSignerDeviceId,
  createEngineRuntimeShell,
} from "@tearleads/client-sdk";
import { purgeOpfsSqliteDatabase } from "@tearleads/client-sdk/sqlite";
import { trustedUserIdentityFromResponse } from "@tearleads/client-sdk/testing";

test("the published package creates an engine runtime shell", () => {
  const tearleads = createEngineRuntimeShell();
  expect(tearleads.apiVersion.current).toBeNull();
  expect(createDocumentSignerDeviceId("abc")).toBe("signing-key:abc");
});

test("the published SQLite entry purges nothing without OPFS", async () => {
  await expect(purgeOpfsSqliteDatabase("smoke.db")).resolves.toBeUndefined();
});

test("the published testing entry decodes an identity response", () => {
  const identity = trustedUserIdentityFromResponse({
    encapsulationKeyFingerprint: "encapsulation",
    encapsulationPublicKey: "AQI=",
    signingKeyFingerprint: "signing",
    signingPublicKey: "AwQ=",
    userId: "user-1",
  });
  expect([...identity.signingPublicKey]).toEqual([3, 4]);
});

test("the bundled @tearleads/core WASM runs ML-DSA-87 and ML-KEM-1024", async () => {
  const sdkRoot = new URL(".", import.meta.resolve("@tearleads/client-sdk"));
  const {
    generateSigningKeyPair,
    sign,
    verify,
    generateKemKeyPair,
    encryptForRecipients,
    decryptAsRecipient,
  } = await import(new URL("internal/crypto/index.js", sdkRoot));

  const signingKeys = generateSigningKeyPair(
    crypto.getRandomValues(new Uint8Array(32)),
  );
  const payload = new TextEncoder().encode("client-sdk wasm smoke");
  const signature = sign(payload, signingKeys.signingPrivateKey);
  expect(verify(signature, payload, signingKeys.signingPublicKey)).toBe(true);
  expect(
    verify(signature, new Uint8Array([1, 2, 3]), signingKeys.signingPublicKey),
  ).toBe(false);

  const kemKeys = generateKemKeyPair(
    crypto.getRandomValues(new Uint8Array(64)),
  );
  const envelope = await encryptForRecipients(payload, [kemKeys.publicKey]);
  const decrypted = await decryptAsRecipient(envelope, kemKeys.secretKey);
  expect([...decrypted]).toEqual([...payload]);
});

test("the published engine WASM resolves and exports tearleads_engine_call", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const wasmUrl = import.meta.resolve(
    "@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm",
  );
  const wasmModule = new WebAssembly.Module(
    readFileSync(fileURLToPath(wasmUrl)),
  );
  const exportNames = WebAssembly.Module.exports(wasmModule).map((e) => e.name);
  expect(exportNames).toContain("tearleads_engine_call");
});
`;

// Node resolves ES modules strictly: every relative import needs its
// extension, and every bare one a declared dependency. The SQLite worker files
// must resolve through the export map, where a host's build finds them.
const nodeImports = `import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

await import("@tearleads/client-sdk");
await import("@tearleads/client-sdk/sqlite");
await import("@tearleads/client-sdk/testing");
for (const file of [
  "engine-worker.js",
  "sqlite3.wasm",
  "sqlite3-licenses.md",
  "tearleads_engine_wasm.wasm",
]) {
  const url = import.meta.resolve("@tearleads/client-sdk/sqlite/" + file);
  if (!existsSync(fileURLToPath(url))) {
    throw new Error(file + " does not resolve to a file");
  }
}
const sdkRoot = new URL(".", import.meta.resolve("@tearleads/client-sdk"));
const {
  generateSigningKeyPair,
  sign,
  verify,
} = await import(new URL("internal/crypto/index.js", sdkRoot));
const signingKeys = generateSigningKeyPair(
  crypto.getRandomValues(new Uint8Array(32)),
);
const payload = new TextEncoder().encode("node wasm smoke");
const signature = sign(payload, signingKeys.signingPrivateKey);
assert.equal(verify(signature, payload, signingKeys.signingPublicKey), true);
assert.equal(verify(signature, new Uint8Array([0]), signingKeys.signingPublicKey), false);
`;

const typecheckSource = `import {
  createEngineRuntimeShell,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type CoLocatedRustEngineCoordinator,
  createBrowserRustEngineCoordinator,
  type CreateBrowserRustEngineCoordinatorOptions,
} from "@tearleads/client-sdk/sqlite";
import { createTestTrustedUserIdentity } from "@tearleads/client-sdk/testing";

export const tearleads: Tearleads = createEngineRuntimeShell();
export const coordinator: (
  options: CreateBrowserRustEngineCoordinatorOptions,
) => CoLocatedRustEngineCoordinator = createBrowserRustEngineCoordinator;
export const identity = createTestTrustedUserIdentity({
  signingKeyFingerprint: "signing",
  signingPublicKey: new Uint8Array(),
  userId: "user-1",
});
`;

function consumerTsconfig(
  module: string,
  moduleResolution: string,
  skipLibCheck: boolean,
) {
  return JSON.stringify({
    compilerOptions: {
      lib: ["ESNext", "DOM"],
      module,
      moduleResolution,
      noEmit: true,
      noUncheckedSideEffectImports: true,
      skipLibCheck,
      strict: true,
      target: "es2022",
      types: [],
    },
    include: ["typecheck.ts"],
  });
}

const bundleEntry = `import {
  createDocumentSignerDeviceId,
  createEngineRuntimeShell,
} from "@tearleads/client-sdk";
import { isPlainRecord } from "@tearleads/client-sdk/engine-workflows";
import { purgeOpfsSqliteDatabase } from "@tearleads/client-sdk/sqlite";
console.log(
  createEngineRuntimeShell,
  createDocumentSignerDeviceId,
  isPlainRecord,
  purgeOpfsSqliteDatabase,
);
`;

function writeConsumer(projectDir: string, tarball: string) {
  mkdirSync(projectDir);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      dependencies: { "@tearleads/client-sdk": `file:${tarball}` },
      devDependencies: { typescript: devDependencies.typescript },
      name: "client-sdk-smoke-consumer",
      private: true,
      type: "module",
    }),
    "smoke.test.js": smokeTest,
    "node-imports.mjs": nodeImports,
    "typecheck.ts": typecheckSource,
    "tsconfig.bundler.json": consumerTsconfig("esnext", "bundler", true),
    "tsconfig.nodenext.json": consumerTsconfig("nodenext", "nodenext", true),
    "tsconfig.bundler.strict.json": consumerTsconfig(
      "esnext",
      "bundler",
      false,
    ),
    "tsconfig.nodenext.strict.json": consumerTsconfig(
      "nodenext",
      "nodenext",
      false,
    ),
    "bundle-entry.js": bundleEntry,
  };
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(projectDir, name), contents);
  }
}

// Consumers typecheck with skipLibCheck: drizzle-orm's and loro-crdt's own
// declarations do not typecheck without it. That setting also skips the SDK's
// declarations, so check them again under TypeScript's default, failing on
// errors in the consumer or the SDK and ignoring the dependencies' own.
function typecheckDeclarations(projectDir: string, tsconfig: string) {
  const result = spawnSync("bun", ["x", "tsc", "-p", tsconfig], {
    cwd: projectDir,
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  const diagnostics = result.stdout
    .split("\n")
    .filter((line) => /\berror TS\d+:/.test(line));
  const errors = diagnostics.filter(
    (line) =>
      !line.startsWith("node_modules/") ||
      line.startsWith("node_modules/@tearleads/"),
  );
  // A failure without diagnostics means tsc itself did not run.
  if (errors.length > 0 || (result.status !== 0 && diagnostics.length === 0)) {
    throw new Error(
      `${tsconfig} failed:\n${errors.join("\n") || result.stderr}`,
    );
  }
}

function checkConsumer(projectDir: string, tarball: string, installer: string) {
  writeConsumer(projectDir, tarball);
  writeHistorySmoke(projectDir);
  run([installer, "install", "--ignore-scripts"], projectDir);
  run(["bun", "test"], projectDir);
  run(["node", "history-smoke.mjs"], projectDir);
  run(["node", "node-imports.mjs"], projectDir);
  run(
    [
      "node",
      "--check",
      "node_modules/@tearleads/client-sdk/sqlite/engine-worker.js",
    ],
    projectDir,
  );
  run(["bun", "x", "tsc", "-p", "tsconfig.bundler.json"], projectDir);
  run(["bun", "x", "tsc", "-p", "tsconfig.nodenext.json"], projectDir);
  typecheckDeclarations(projectDir, "tsconfig.bundler.strict.json");
  typecheckDeclarations(projectDir, "tsconfig.nodenext.strict.json");
  run(
    [
      "bun",
      "build",
      "bundle-entry.js",
      "--target",
      "browser",
      "--outdir",
      "bundle",
    ],
    projectDir,
  );
  const bundled = readFileSync(
    join(projectDir, "bundle", "bundle-entry.js"),
    "utf8",
  );
  if (!bundled.includes("createWasmTransport")) {
    throw new Error(
      "browser bundle did not include @tearleads/core syncGlue; bundle assertion would be vacuous",
    );
  }
  if (bundled.includes("tearleads_wasm_bg.wasm")) {
    throw new Error(
      "browser bundle contains an external tearleads_wasm_bg.wasm URL reference",
    );
  }
}

try {
  const distDir = join(workDir, "dist");
  await buildPackage(distDir);
  run(["npm", "pack", "--pack-destination", workDir], distDir);
  const tarball = readdirSync(workDir).find((file) => file.endsWith(".tgz"));
  if (!tarball) {
    throw new Error("npm pack produced no tarball");
  }

  for (const installer of ["bun", "npm"]) {
    checkConsumer(
      join(workDir, `consumer-${installer}`),
      join(workDir, tarball),
      installer,
    );
  }
  console.log(
    "Smoke test passed: the packed package installs, runs under Bun and Node, typechecks, and bundles.",
  );
} finally {
  rmSync(workDir, { force: true, recursive: true });
}
