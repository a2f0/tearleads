import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Serves a small site through the Workers runtime with the deployed Wrangler
 * configuration, script, `_headers`, and `_redirects`, because Cloudflare
 * applies those rules and decides which requests reach the script.
 */
const website = resolve(import.meta.dir, "..");
const START_TIMEOUT_MS = 60_000;
const YEAR_LONG = "public, max-age=31536000, immutable";
const NAVIGATION = { accept: "text/html", "sec-fetch-mode": "navigate" };
const SUBRESOURCE = { accept: "*/*", "sec-fetch-mode": "cors" };

let site: string;
let server: Bun.Subprocess<"ignore", "pipe", "pipe">;
let origin: string;

beforeAll(async () => {
  site = await mkdtemp(join(tmpdir(), "website-worker-"));
  for (const path of ["wrangler.jsonc", "src/worker/missingFileWorker.ts"]) {
    await Bun.write(join(site, path), Bun.file(join(website, path)));
  }
  for (const rules of ["_headers", "_redirects"]) {
    await Bun.write(
      join(site, "dist", rules),
      Bun.file(join(website, "public", rules)),
    );
  }
  await Bun.write(join(site, "dist/index.html"), "home");
  await Bun.write(join(site, "dist/404.html"), "page not found");
  await Bun.write(join(site, "dist/docs/index.html"), "docs");
  await Bun.write(join(site, "dist/_astro/page.js"), "export {};");
  await Bun.write(join(site, "dist/screenshot-gallery/img/1.webp"), "image");
  server = Bun.spawn(
    [
      "node",
      "--experimental-strip-types",
      join(import.meta.dir, "missingFileWorkerServer.ts"),
      join(site, "wrangler.jsonc"),
    ],
    {
      cwd: website,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const errors = new Response(server.stderr).text();
  const timeout = setTimeout(() => server.kill(), START_TIMEOUT_MS);
  let output = "";
  for await (const chunk of server.stdout) {
    output += new TextDecoder().decode(chunk);
    const ready = /WEBSITE_READY (\S+)/.exec(output)?.[1];
    if (ready !== undefined) {
      origin = ready;
      break;
    }
  }
  clearTimeout(timeout);
  if (origin === undefined) {
    throw new Error(`The website never started:\n${output}${await errors}`);
  }
}, START_TIMEOUT_MS + 10_000);

afterAll(async () => {
  server?.kill();
  const kill = setTimeout(() => server?.kill("SIGKILL"), 3_000);
  await server?.exited;
  clearTimeout(kill);
  await rm(site, { force: true, recursive: true });
}, 10_000);

async function get(path: string, headers: Record<string, string>) {
  const response = await fetch(new URL(path, origin), { headers });
  return {
    body: await response.text(),
    cacheControl: response.headers.get("cache-control"),
    status: response.status,
  };
}

test("a file under a long-lived path is kept for a year", async () => {
  for (const headers of [SUBRESOURCE, NAVIGATION]) {
    expect(await get("/_astro/page.js", headers)).toEqual({
      body: "export {};",
      cacheControl: YEAR_LONG,
      status: 200,
    });
    expect(await get("/screenshot-gallery/img/1.webp", headers)).toEqual({
      body: "image",
      cacheControl: YEAR_LONG,
      status: 200,
    });
  }
});

test("a missing file is never stored, however it is requested", async () => {
  for (const path of [
    "/_astro/gone.js",
    "/screenshot-gallery/img/gone.webp",
    "/gone",
  ]) {
    for (const headers of [SUBRESOURCE, NAVIGATION, {}]) {
      expect(await get(path, headers)).toEqual({
        body: "page not found",
        cacheControl: "no-store",
        status: 404,
      });
    }
  }
});

test("a missing file that a browser kept is not kept for longer", async () => {
  const etag = (await fetch(new URL("/_astro/gone.js", origin))).headers.get(
    "etag",
  );
  if (etag === null) throw new Error("The 404 page has no ETag to send back");
  expect(
    await get("/_astro/gone.js", { ...SUBRESOURCE, "if-none-match": etag }),
  ).toEqual({ body: "page not found", cacheControl: "no-store", status: 404 });
});

test("pages are still checked for changes on every visit", async () => {
  for (const [path, body] of [
    ["/", "home"],
    ["/docs/", "docs"],
    ["/docs", "docs"],
  ] as const) {
    expect(await get(path, NAVIGATION)).toEqual({
      body,
      cacheControl: "public, no-cache, must-revalidate",
      status: 200,
    });
  }
});

test("a moved page still redirects to its new address", async () => {
  const response = await fetch(new URL("/docs/limits/", origin), {
    headers: NAVIGATION,
    redirect: "manual",
  });
  expect(response.status).toBe(301);
  expect(response.headers.get("location")).toBe("/docs/limits-hard/");
  expect(response.headers.get("cache-control")).not.toBe("no-store");
});
