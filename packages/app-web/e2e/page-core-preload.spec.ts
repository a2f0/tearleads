import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { injectPageCorePreload } from "../scripts/pageCoreAsset";
import { PAGE_CORE_REQUEST } from "../src/page-core/fetchPageCore";

const CORE_PATH = "/tearleads-core-test.wasm";
const EMPTY_MODULE = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const SCRIPT = `
  globalThis.compiled = WebAssembly.compileStreaming(
    fetch(${JSON.stringify(CORE_PATH)}, ${JSON.stringify(PAGE_CORE_REQUEST)}),
  ).then((module) => module instanceof WebAssembly.Module);
`;

// Browsers differ in which requests may reuse a preload. A mismatch is only
// visible on the network, as a second download of the same file.
test("the preloaded page core is downloaded once @cross-browser", async ({
  page,
}) => {
  let downloads = 0;
  const files: Record<string, readonly [string, string | Buffer]> = {
    "/": [
      "text/html",
      injectPageCorePreload(
        '<!doctype html><head><script type="module" src="/entry.js"></script></head>',
        CORE_PATH,
      ),
    ],
    "/entry.js": ["text/javascript", SCRIPT],
    [CORE_PATH]: ["application/wasm", EMPTY_MODULE],
  };
  const server = createServer((request, response) => {
    const file = files[request.url ?? ""];
    if (request.url === CORE_PATH) downloads += 1;
    response.writeHead(file ? 200 : 404, {
      "Cache-Control": "no-store",
      "Content-Type": file?.[0] ?? "text/plain",
    });
    response.end(file?.[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("The preload server has no TCP address.");
    }
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.waitForFunction(() => Reflect.get(globalThis, "compiled"));
    expect(downloads).toBe(1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
