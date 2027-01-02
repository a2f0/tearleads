import { expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

const website = resolve(import.meta.dir, "..");

/** Runs a command in this package, and keeps everything it printed. */
export async function runInWebsite(
  command: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly code: number; readonly log: string }> {
  const child = Bun.spawn(command, {
    cwd: website,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Drain both pipes so a full stdout buffer cannot stall the command.
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, log: `${stdout}\n${stderr}` };
}

/**
 * Direct Astro builds skip prebuild. Stage what it would: the icons and
 * preview image (gitignored, and linked from every page) and the screenshot
 * manifest.
 */
export async function stageSiteAssets(): Promise<void> {
  for (const script of ["images", "screenshots"]) {
    const { code, log } = await runInWebsite([process.execPath, "run", script]);
    expect(code, log).toBe(0);
  }
}

/** Builds the site into `output`, with `env` on top of this process's own. */
export async function buildSite(
  output: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const { code, log } = await runInWebsite(
    [resolve(website, "node_modules/.bin/astro"), "build", "--outDir", output],
    {
      ...process.env,
      ASTRO_TELEMETRY_DISABLED: "1",
      NODE_ENV: "production",
      PUBLIC_STRIPE_CUSTOMER_PORTAL_URL:
        "https://billing.stripe.com/p/login/test",
      ...env,
    },
  );
  expect(code, log).toBe(0);
}

/** Every page built under `path`, keyed by its site path, e.g. "/pricing/". */
export async function builtPages(
  output: string,
  path = "/",
): Promise<Map<string, string>> {
  const pages = new Map<string, string>();
  const directory = resolve(output, `.${path}`);
  for (const file of await readdir(directory, { recursive: true })) {
    if (!file.endsWith("index.html")) continue;
    pages.set(
      `${path}${file.slice(0, -"index.html".length)}`,
      await Bun.file(resolve(directory, file)).text(),
    );
  }
  return pages;
}
