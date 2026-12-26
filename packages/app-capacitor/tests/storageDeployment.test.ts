import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  copyRepoFiles,
  createRealTempDir,
  readCallLog,
  removeDir,
  runCapturedProcess,
  writeExecutables,
} from "./support/shellScriptTestKit";

async function runStorageScript(
  scriptPath: string,
  args: string[],
  failure = "",
) {
  const root = await createRealTempDir("tearleads-storage-deploy-");
  try {
    await copyRepoFiles(root, [scriptPath]);
    await writeExecutables(root, {
      "bin/git": '#!/bin/sh\nprintf "%s\\n" "$STORAGE_TEST_ROOT"',
      ...(scriptPath !== "terraform/scripts/run-storage-stack.sh"
        ? {
            "terraform/scripts/run-storage-stack.sh": [
              "#!/bin/sh",
              'printf "storage %s\\n" "$*" >> "$STORAGE_TEST_LOG"',
              '[ "$STORAGE_TEST_FAILURE" != storage ] || exit 8',
            ],
          }
        : {}),
      "terraform/scripts/common.sh": [
        'load_secrets_env() { echo secrets >> "$STORAGE_TEST_LOG"; }',
        'export_tf_state_env() { echo state >> "$STORAGE_TEST_LOG"; }',
        "validate_cloudflare_env() { :; }",
        "validate_domain_env() { :; }",
      ],
      "bin/terraform":
        '#!/bin/sh\nprintf "terraform %s\\n" "$*" >> "$STORAGE_TEST_LOG"',
    });
    const log = resolve(root, "calls.log");
    const { exitCode, stderr } = await runCapturedProcess(
      ["bash", resolve(root, scriptPath), ...args],
      {
        env: {
          PATH: `${root}/bin:/usr/bin:/bin`,
          STORAGE_TEST_ROOT: root,
          STORAGE_TEST_LOG: log,
          STORAGE_TEST_FAILURE: failure,
        },
        ignoreStdout: true,
      },
    );
    const calls = await readCallLog(log);
    return { exitCode, stderr, calls, root };
  } finally {
    await removeDir(root);
  }
}

test("production deployment only reads existing storage", async () => {
  const result = await runStorageScript(
    "terraform/scripts/prepare-storage.sh",
    ["prod"],
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toEqual(["storage prod output -json bucket"]);
});

test("production preparation fails when storage has not been provisioned", async () => {
  const result = await runStorageScript(
    "terraform/scripts/prepare-storage.sh",
    ["prod"],
    "storage",
  );
  expect(result.exitCode).toBe(8);
});

test("staging deployment provisions disposable storage", async () => {
  const result = await runStorageScript(
    "terraform/scripts/prepare-storage.sh",
    ["staging"],
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toEqual(["storage staging apply -auto-approve"]);
});

for (const args of [[], ["unknown"]]) {
  test(`storage preparation rejects ${args.join(" ")} before changing infrastructure`, async () => {
    const result = await runStorageScript(
      "terraform/scripts/prepare-storage.sh",
      args,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage:");
    expect(result.calls).toEqual([]);
  });
}

for (const args of [[], ["prod"], ["prod", "destroy"], ["unknown", "apply"]]) {
  test(`storage wrapper rejects ${args.join(" ")} before loading credentials`, async () => {
    const result = await runStorageScript(
      "terraform/scripts/run-storage-stack.sh",
      args,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage:");
    expect(result.calls).toEqual([]);
  });
}

for (const [tier, action, args] of [
  ["prod", "plan", ["-out=review.tfplan"]],
  ["prod", "apply", ["review.tfplan"]],
  ["prod", "output", ["-json", "api_storage"]],
  ["staging", "destroy", []],
  ["staging", "destroy", ["--auto-approve"]],
] as const) {
  test(`storage ${tier} ${action} preserves Terraform arguments and confirmation`, async () => {
    const result = await runStorageScript(
      "terraform/scripts/run-storage-stack.sh",
      [tier, action, ...args],
    );
    const terraform = `terraform -chdir=${result.root}/terraform/stacks/${tier}/storage`;
    const input =
      action === "plan" || action === "apply" ? ["-input=false"] : [];
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls).toEqual([
      "secrets",
      "state",
      `${terraform} init -input=false -reconfigure`,
      [terraform, action, ...input, ...args].join(" "),
    ]);
  });
}
