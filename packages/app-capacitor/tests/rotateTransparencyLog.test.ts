import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  copyRepoFiles,
  createRealTempDir,
  REPO_ROOT,
  removeDir,
  runCapturedProcess,
} from "./support/shellScriptTestKit";

// scripts/admin/rotateTransparencyLog.sh moves a tier to a fresh transparency
// log. The API, the witness, and the clients each hold part of one log's
// configuration, so the real generators and validators run here: a rotation
// that left the three files disagreeing would only surface after a reset.

const SCRIPT = "scripts/admin/rotateTransparencyLog.sh";
const BASE = "transparency.tearleads.com/v1/prod";
const FILES = ["app.env", "witness.env", "worker.env"] as const;
const MANIFESTS = [
  ["BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON", "dotenv-web"],
  ["VITE_TRANSPARENCY_TRUST_MANIFEST_JSON", "dotenv-capacitor"],
] as const;

type EnvFile = (typeof FILES)[number];
type EnvFiles = Record<EnvFile, string>;

async function runChecked(
  cmd: readonly string[],
  env: Record<string, string> = {},
) {
  const run = await runCapturedProcess(cmd, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
  });
  if (run.exitCode !== 0) throw new Error(run.stderr);
  return run.stdout;
}

/** The value a shell gives `name` after sourcing `text`. */
async function shellValue(text: string, name: string) {
  return runChecked([
    "bash",
    "-c",
    `eval "$1"; printf %s "\${!2-}"`,
    "bash",
    text,
    name,
  ]);
}

/** A tier's files as docs/keying-design/witnessing.md sets them up. */
async function tierFiles(
  options: {
    readonly logId?: string;
    readonly manifests?: boolean;
    readonly quorum?: readonly string[];
  } = {},
): Promise<EnvFiles> {
  const generated = await runChecked([
    process.execPath,
    "packages/witness/scripts/generateWitnessEnv.ts",
    ...["--tier", "prod", "--domain", "tearleads.com", "--generate-log-seeds"],
    ...["--log-id", options.logId ?? BASE],
    ...(options.quorum ?? []),
  ]);
  const [witness = "", worker = ""] = generated.split("\n\n");
  let app =
    "export TF_VAR_domain=tearleads.com\nJWT_SECRET='app & secret/1'\n\n# Client manifests\n";
  if (options.manifests !== false) {
    for (const [, format] of MANIFESTS) {
      app += await runChecked([
        ...["bash", "-c", `eval "$1"; shift; exec "$@"`, "bash", worker],
        process.execPath,
        "packages/api/scripts/exportTransparencyManifest.ts",
        ...["--tier", "prod", "--genesis-tree-size", "0", "--format", format],
      ]);
    }
  }
  return {
    "app.env": app,
    "witness.env": `${witness}\n`,
    "worker.env": `export DOCUMENT_SYNC_CURSOR_HMAC_KEY=cursor-key\nexport TWO_FACTOR_SECRET_KEY=two-factor-key\n\n${worker}`,
  };
}

async function rotate(
  files: Partial<EnvFiles>,
  args: readonly string[] = ["prod"],
  options: {
    readonly env?: Record<string, string>;
    readonly traced?: boolean;
  } = {},
) {
  const root = await createRealTempDir("tearleads-rotate-log-");
  const secrets = resolve(root, ".secrets/prod");
  try {
    await copyRepoFiles(root, [SCRIPT, "terraform/scripts", "scripts/lib"]);
    await symlink(resolve(REPO_ROOT, "packages"), resolve(root, "packages"));
    await mkdir(secrets, { recursive: true });
    await Bun.write(resolve(secrets, "shared.env"), "SHARED=1\n");
    for (const [name, text] of Object.entries(files))
      await Bun.write(resolve(secrets, name), text);
    const run = await runCapturedProcess(
      [
        "bash",
        ...(options.traced ? ["-x"] : []),
        resolve(root, SCRIPT),
        ...args,
      ],
      { cwd: root, env: { ...process.env, ...options.env } },
    );
    const names = (await readdir(secrets)).sort();
    const read = (name: string) => readFile(resolve(secrets, name), "utf8");
    const after = Object.fromEntries(
      await Promise.all(
        Object.keys(files).map(async (name) => [name, await read(name)]),
      ),
    ) as EnvFiles;
    const backups = Object.fromEntries(
      await Promise.all(
        names
          .filter((name) => name.includes(".bak-"))
          .map(async (name) => [name.split(".bak-")[0], await read(name)]),
      ),
    ) as Partial<EnvFiles>;
    return { ...run, after, backups, names };
  } finally {
    await removeDir(root);
  }
}

async function expectRefusal(
  files: Partial<EnvFiles>,
  message: string,
  args?: readonly string[],
) {
  const run = await rotate(files, args);
  expect(run.exitCode, run.stdout).toBe(1);
  expect(run.stderr).toContain(message);
  expect(run.after).toEqual(files as EnvFiles);
  // Neither a backup nor a staging folder stays behind.
  expect(run.names).toEqual([...Object.keys(files), "shared.env"].sort());
}

test("a rotation moves the API, witness, and client settings to the next log together", async () => {
  const files = await tierFiles({
    quorum: [
      ...["--slots", "6", "--required-witnesses", "4"],
      ...["--max-colluding-faults", "1"],
    ],
  });
  const run = await rotate(files);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.stdout).toContain(`from ${BASE} to ${BASE}/r2.`);

  const { after } = run;
  const signing = JSON.parse(
    await shellValue(
      after["worker.env"],
      "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
    ),
  );
  expect(signing).toEqual([expect.objectContaining({ logId: `${BASE}/r2` })]);
  for (const seed of ["mlDsa87SeedBase64", "c2spEd25519SeedBase64"])
    expect(files["worker.env"]).not.toContain(signing[0][seed]);
  const [policy] = JSON.parse(
    await shellValue(after["worker.env"], "TRANSPARENCY_WITNESS_CONFIG_JSON"),
  );
  expect(policy).toMatchObject({
    logId: `${BASE}/r2`,
    maxColludingFaults: 1,
    requiredWitnesses: 4,
  });
  expect(policy.witnesses).toHaveLength(6);
  expect(
    JSON.parse(
      await shellValue(after["witness.env"], "WITNESS_ALLOWED_LOGS_JSON"),
    ),
  ).toEqual([expect.objectContaining({ origin: `${BASE}/r2` })]);
  for (const [name] of MANIFESTS) {
    const manifest = JSON.parse(await shellValue(after["app.env"], name));
    expect(manifest.globalLog).toMatchObject({
      genesisAnchor: { treeSize: 0 },
      logId: `${BASE}/r2`,
    });
  }

  // Unrelated settings keep their values, and each old setting is replaced.
  for (const [name, value] of [
    ["DOCUMENT_SYNC_CURSOR_HMAC_KEY", "cursor-key"],
    ["TWO_FACTOR_SECRET_KEY", "two-factor-key"],
  ] as const)
    expect(await shellValue(after["worker.env"], name)).toBe(value);
  expect(await shellValue(after["app.env"], "JWT_SECRET")).toBe(
    "app & secret/1",
  );
  for (const name of FILES)
    expect(after[name].split("\n")).toHaveLength(
      files[name].split("\n").length,
    );
  expect(run.backups).toEqual(files);
}, 60_000);

test("a second rotation counts on, and a tier without client manifests gains none", async () => {
  const files = await tierFiles({ logId: `${BASE}/r9`, manifests: false });
  const run = await rotate(files);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(
    await shellValue(run.after["worker.env"], "TRANSPARENCY_ACTIVE_LOG_ID"),
  ).toBe(`${BASE}/r10`);
  expect(run.after["app.env"]).toBe(files["app.env"]);
}, 60_000);

// The soft reset keeps the live tier's seeds in its private run record.
test("--backup-dir keeps the originals there and out of the secrets folder", async () => {
  const files = await tierFiles();
  const backups = await createRealTempDir("tearleads-rotate-backup-");
  try {
    const run = await rotate(files, ["prod", "--backup-dir", backups]);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.names).toEqual([...FILES, "shared.env"].sort());
    const kept = (await readdir(backups)).sort();
    expect(kept.map((name) => name.split(".bak-")[0])).toEqual([...FILES]);
    expect(
      await Promise.all(
        kept.map((name) => readFile(resolve(backups, name), "utf8")),
      ),
    ).toEqual(FILES.map((name) => files[name]));

    const missing = resolve(backups, "missing");
    await expectRefusal(files, "missing", ["prod", "--backup-dir", missing]);
  } finally {
    await removeDir(backups);
  }
}, 60_000);

test("a traced rotation prints no seed, old or new", async () => {
  const files = await tierFiles();
  const run = await rotate(files, ["prod"], { traced: true });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.stderr).toContain("+ ");
  const seeds = [files, run.after].flatMap((state) =>
    [
      ...`${state["worker.env"]}${state["witness.env"]}`.matchAll(
        /"\w*[sS]eedBase64":"([^"]+)"/gu,
      ),
    ].map((match) => match[1] ?? ""),
  );
  expect(seeds).toHaveLength(12);
  for (const seed of seeds)
    expect(`${run.stdout}${run.stderr}`.includes(seed)).toBe(false);
}, 60_000);

// Each edit makes files that one generated log, witnessed by this tier's own
// slots, could not replace without losing something.
test.each<readonly [string, EnvFile, string, string, string]>([
  [
    "a second log's signing seeds",
    "worker.env",
    "SIGNING_CONFIG_JSON='[",
    `SIGNING_CONFIG_JSON='[{"logId":"${BASE}/shards/org"},`,
    "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON must hold exactly the active log",
  ],
  [
    "a second witnessed log",
    "witness.env",
    "ALLOWED_LOGS_JSON='[",
    `ALLOWED_LOGS_JSON='[{"origin":"${BASE}/shards/org"},`,
    "WITNESS_ALLOWED_LOGS_JSON must hold exactly the active log",
  ],
  [
    "a witness option the generator lacks",
    "worker.env",
    '"requiredWitnesses":',
    '"requestTimeoutMs":20000,"requiredWitnesses":',
    "sets an option the generator cannot carry over",
  ],
  [
    "an independent witness, which must not quietly become self-hosted",
    "worker.env",
    "witness.tearleads.com/w4+",
    "witness.example.org/main+",
    "external witnesses must accept a new log first",
  ],
  [
    "an unrelated witness setting",
    "witness.env",
    "export WITNESS_SLOTS_JSON",
    "export OTHER=1\nexport WITNESS_SLOTS_JSON",
    "Rewriting witness.env would change more than its transparency settings",
  ],
  [
    "a setting on the same line as a rotated one",
    "app.env",
    "'\nexport VITE",
    "' OTHER=1\nexport VITE",
    "Rewriting app.env would change more than its transparency settings",
  ],
])(
  "a rotation that would lose %s changes no file",
  async (_lost, name, text, replacement, message) => {
    const files = await tierFiles();
    expect(files[name]).toContain(text);
    await expectRefusal(
      { ...files, [name]: files[name].replace(text, replacement) },
      message,
    );
  },
  60_000,
);

test("a tier with no log, or only external witnesses, has nothing to rotate here", async () => {
  const files = await tierFiles();
  const { "witness.env": _, ...external } = files;
  await expectRefusal(external, "external witnesses must accept a new log");
  await expectRefusal(
    { ...files, "worker.env": "export TWO_FACTOR_SECRET_KEY=key\n" },
    "has no TRANSPARENCY_ACTIVE_LOG_ID",
  );
}, 60_000);

test("--log-id only skips ahead on the tier's own log", async () => {
  const files = await tierFiles({ logId: `${BASE}/r5` });
  for (const logId of [
    `${BASE}/r5`,
    `${BASE}/r2`,
    BASE,
    `${BASE}/shards/org`,
    "transparency.tearleads.com/v1/staging/r6",
  ])
    await expectRefusal(files, "The new log ID must be", [
      "prod",
      "--log-id",
      logId,
    ]);
  const run = await rotate(files, ["prod", "--log-id", `${BASE}/r8`]);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.stdout).toContain(`from ${BASE}/r5 to ${BASE}/r8.`);
}, 60_000);

test.each([
  [[]],
  [["dev"]],
  [["prod", "--log-id"]],
  [["prod", "--force", "1"]],
])("usage errors load no secrets: %j", async (args) => {
  const run = await rotate({}, args);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(`Usage: ${SCRIPT}`);
});
