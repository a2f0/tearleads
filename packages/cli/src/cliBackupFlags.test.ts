import { expect, test } from "bun:test";
import { runCli, usage } from "./cli";
import { testContext } from "./cli.testUtils";

test("backup and restore validate operands and flag combinations", async () => {
  const operandErrors: [string[], string][] = [
    [
      ["backup", "a.tbu", "b.tbu"],
      "backup takes at most one output file or directory; quote a path that has spaces.",
    ],
    [["restore"], "restore needs the .tbu backup file to restore."],
    [
      ["restore", "a.tbu", "b.tbu"],
      "restore takes one .tbu backup file; quote a path that has spaces.",
    ],
  ];
  for (const [argv, message] of operandErrors) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([message, usage]);
  }

  const flagErrors: [string[], string][] = [
    [
      ["ls", "--offline"],
      "--offline, --no-blobs, and --no-password apply to backup.",
    ],
    [
      ["ls", "--no-blobs"],
      "--offline, --no-blobs, and --no-password apply to backup.",
    ],
    [
      ["ls", "--no-password"],
      "--offline, --no-blobs, and --no-password apply to backup.",
    ],
    [["backup", "--inspect"], "--inspect applies to restore."],
    [["ls", "--force"], "--force applies to backup and restore."],
    [
      ["backup", "--offline", "--ephemeral"],
      "--offline cannot be combined with --ephemeral.",
    ],
    [
      ["backup", "--offline", "--key-stdin"],
      "--offline cannot be combined with --key-stdin.",
    ],
    [
      ["backup", "--offline", "--api-url", "http://127.0.0.1:1"],
      "--offline cannot be combined with --api-url.",
    ],
    [
      ["backup", "--offline", "--org", "org-1"],
      "--offline cannot be combined with --org.",
    ],
    [
      ["restore", "a.tbu", "--inspect", "--force"],
      "--inspect cannot be combined with --force.",
    ],
    [
      ["restore", "a.tbu", "--inspect", "--identity", "work"],
      "--inspect cannot be combined with --identity.",
    ],
    [
      ["restore", "a.tbu", "--inspect", "--org", "org-1"],
      "--org does not apply to restore.",
    ],
    [
      ["restore", "a.tbu", "--org", "org-1"],
      "--org does not apply to restore.",
    ],
  ];
  for (const [argv, message] of flagErrors) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([message]);
  }
});
