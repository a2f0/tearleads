import { expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import missingAssetWorker from "../src/worker/missingAssetWorker";

const shell = "<!doctype html><title>Tearleads</title>";

async function serve(path: string, headers: Record<string, string>) {
  const assetRequests: string[] = [];
  const response = await missingAssetWorker.fetch(
    new Request(`https://app.tearleads.com${path}`, { headers }),
    {
      ASSETS: {
        fetch: (request) => {
          assetRequests.push(new URL(request.url).pathname);
          return Promise.resolve(
            new Response(shell, { headers: { "content-type": "text/html" } }),
          );
        },
      },
    },
  );
  return { assetRequests, response };
}

test("a missing asset is a non-cacheable 404, never the app shell", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const [path, headers, expectedDest, expectedMode] of [
      // The entry module script after a deploy.
      [
        "/chunk-vvvh3yfx.js",
        { accept: "*/*", "sec-fetch-dest": "script", "sec-fetch-mode": "cors" },
        "script",
        "cors",
      ],
      // The service worker precaching the chunk.
      [
        "/chunk-vvvh3yfx.js",
        { accept: "*/*", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" },
        "empty",
        "cors",
      ],
      // A stylesheet, which accepts anything but does not ask for HTML.
      [
        "/chunk-p0hgvq9g.css",
        { accept: "text/css,*/*;q=0.1", "sec-fetch-dest": "style" },
        "style",
        null,
      ],
      // The web app manifest, which must never fall back to index.html.
      [
        "/manifest.webmanifest",
        {
          accept: "application/manifest+json,*/*;q=0.1",
          "sec-fetch-dest": "manifest",
          "sec-fetch-mode": "cors",
        },
        "manifest",
        "cors",
      ],
    ] as const) {
      warn.mockClear();
      const { assetRequests, response } = await serve(path, headers);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
      expect(assetRequests).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        event: "missing_asset",
        method: "GET",
        pathname: path,
        secFetchDest: expectedDest,
        secFetchMode: expectedMode,
        status: 404,
      });
    }
  } finally {
    warn.mockRestore();
  }
});

test("missing asset 404 logs strip query parameters, redact non-asset paths, and contain no PII", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { response } = await serve(
      "/chunk-vvvh3yfx.js?token=secret-token&user=alice@example.com",
      {
        accept: "*/*",
        cookie: "session=top-secret",
        "sec-fetch-dest": "script",
        "sec-fetch-mode": "cors",
      },
    );
    expect(response.status).toBe(404);
    expect(warn).toHaveBeenCalledTimes(1);
    const raw = String(warn.mock.calls[0]?.[0]);
    expect(raw).not.toContain("secret-token");
    expect(raw).not.toContain("alice@example.com");
    expect(raw).not.toContain("top-secret");
    expect(raw).not.toContain("?");
    expect(JSON.parse(raw)).toEqual({
      event: "missing_asset",
      method: "GET",
      pathname: "/chunk-vvvh3yfx.js",
      secFetchDest: "script",
      secFetchMode: "cors",
      status: 404,
    });

    // Non-HTML requests to client routes (e.g., link unfurlers) must never log
    // user record identifiers.
    warn.mockClear();
    const clientRoute = await serve(
      "/app/contacts/contact/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      { accept: "*/*" },
    );
    expect(clientRoute.response.status).toBe(404);
    expect(warn).toHaveBeenCalledTimes(1);
    const redactedRaw = String(warn.mock.calls[0]?.[0]);
    expect(redactedRaw).not.toContain("9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d");
    expect(JSON.parse(redactedRaw)).toEqual({
      event: "missing_asset",
      method: "GET",
      pathname: "other",
      secFetchDest: null,
      secFetchMode: null,
      status: 404,
    });
  } finally {
    warn.mockRestore();
  }
});

test("a client route opens even when its request is not marked as a navigation", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const accept = "text/html,application/xhtml+xml,*/*;q=0.8";
  try {
    for (const headers of [
      // Firefox forwarding a service worker's fetch(event.request).
      { accept, "sec-fetch-dest": "empty", "sec-fetch-mode": "same-origin" },
      // A browser without Fetch Metadata.
      { accept },
    ]) {
      const { assetRequests, response } = await serve(
        "/app/org-manager/billing",
        headers,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(shell);
      expect(assetRequests).toEqual(["/app/org-manager/billing"]);
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test.each(["wrangler.app.jsonc", "wrangler.demo.jsonc"] as const)(
  "%s enables Workers Observability without raw invocation logs",
  async (filename) => {
    const raw = await readFile(
      new URL(`../${filename}`, import.meta.url),
      "utf8",
    );
    const config = Bun.JSONC.parse(raw) as {
      observability?: {
        enabled?: boolean;
        logs?: { enabled?: boolean; invocation_logs?: boolean };
      };
    };
    expect(config.observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
    });
  },
);
