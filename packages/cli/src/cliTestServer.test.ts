import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { serveCliTestApi } from "./cli.testUtils";

test("serveCliTestApi listens on loopback and answers requests", async () => {
  const server = serveCliTestApi(() => new Response("ok"));
  try {
    expect(server.url.hostname).toBe("127.0.0.1");
    const response = await fetch(server.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  } finally {
    server.stop(true);
  }
});

test("every CLI E2E test uses serveCliTestApi instead of raw Bun.serve", async () => {
  const dir = new URL("./", import.meta.url);
  const files = (await readdir(dir))
    .filter((name) => name.endsWith(".e2e.test.ts"))
    .sort();
  expect(files.length).toBeGreaterThan(0);

  const rawServeFiles: string[] = [];
  for (const name of files) {
    const source = await readFile(new URL(name, dir), "utf8");
    if (/\bBun\.serve\s*\(/u.test(source)) {
      rawServeFiles.push(name);
    }
  }
  expect(rawServeFiles).toEqual([]);
});
