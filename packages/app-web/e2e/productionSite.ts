import { execFile } from "node:child_process";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import {
  SENTRY_TEST_COMMIT,
  SENTRY_TEST_DSN,
  SENTRY_UPLOAD_TOKEN_SENTINEL,
} from "./productionSentryAssertions";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const contentTypes: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

/** The server takes a request for this file and never answers it. */
export const LOST_REQUEST_PATH = "/lost-request.js";

export interface ProductionSite {
  readonly close: () => Promise<void>;
  readonly distDir: string;
  /** How many requests for {@link LOST_REQUEST_PATH} came in. */
  readonly lostRequests: () => number;
  readonly origin: string;
  /** Publishes another directory, as a deploy does. */
  readonly serve: (distDir: string) => void;
  /** Forwards non-asset API requests to a local API origin (same-origin for CSP). */
  readonly setApiOrigin: (apiOrigin: string | null) => void;
  /** While silent, the server takes every request and never answers it. */
  readonly setSilent: (silent: boolean) => void;
}

// Serve deployment output without Bun's development bundler, which selects a
// different Loro entrypoint and masks missing WASM assets. Also apply the exact
// production Content-Security-Policy from scripts/deployAppWeb.sh so inline
// scripts or blocked assets break this test instead of production.
async function readDeployCspHeader(): Promise<string> {
  const script = await readFile(
    join(appDir, "scripts", "deployAppWeb.sh"),
    "utf8",
  );
  const match = script.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  if (!match?.[1]) {
    throw new Error("Missing Content-Security-Policy in deployAppWeb.sh");
  }
  return match[1].trim();
}

function proxyToApi(
  apiOrigin: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const target = new URL(request.url ?? "/", apiOrigin);
  // Keep the client's Host header so the dev API binds registration/login
  // challenges to the same-origin proxy address the client signed for.
  const upstream = httpRequest(
    {
      headers: { ...request.headers, connection: "close" },
      hostname: target.hostname,
      method: request.method ?? "GET",
      path: `${target.pathname}${target.search}`,
      port: target.port,
    },
    (upstreamRes) => {
      response.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(response);
    },
  );
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
}

/** Builds one variant into `dist/` and serves it as Cloudflare does. */
export async function startProductionSite(
  variant: string,
): Promise<ProductionSite> {
  const cspHeader = await readDeployCspHeader();
  const distDir = join(appDir, "dist");
  let servedDir = distDir;
  let apiOrigin: string | null = null;
  let isSilent = false;
  let lostRequests = 0;
  const server = createServer((request, response) => {
    if (isSilent) return;
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === LOST_REQUEST_PATH) {
      lostRequests += 1;
      return;
    }
    if (apiOrigin !== null && request.method !== "GET") {
      proxyToApi(apiOrigin, request, response);
      return;
    }
    // Cloudflare Static Assets redirects this filename to its canonical URL.
    if (pathname === "/index.html") {
      response.writeHead(308, { Location: "/" });
      response.end();
      return;
    }
    const filename = pathname === "/" ? "index.html" : `.${pathname}`;
    void readFile(join(servedDir, filename)).then(
      (bytes) => {
        response.writeHead(200, {
          "Content-Security-Policy": cspHeader,
          "Content-Type":
            contentTypes[extname(filename)] ?? "application/octet-stream",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        response.end(bytes);
      },
      () => {
        if (apiOrigin !== null) {
          proxyToApi(apiOrigin, request, response);
          return;
        }
        response.writeHead(404);
        response.end();
      },
    );
  });
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Static production server has no TCP address.");
    }
    const origin = `http://127.0.0.1:${address.port}`;
    // pree2e already builds the SDK. Avoid prebuild clearing its dist while
    // the other browser tests are using the development server.
    await promisify(execFile)("sh", ["-c", packageJson.scripts.build], {
      cwd: appDir,
      env: {
        ...process.env,
        BUN_PUBLIC_APP_VARIANT: variant,
        BUN_PUBLIC_SENTRY_DSN: SENTRY_TEST_DSN,
        BUN_PUBLIC_SENTRY_ENVIRONMENT: "staging",
        BUN_PUBLIC_SENTRY_COMMIT: SENTRY_TEST_COMMIT,
        SENTRY_AUTH_TOKEN: SENTRY_UPLOAD_TOKEN_SENTINEL,
        BUN_PUBLIC_API_BASE_URL: `${origin}/api`,
        BUN_PUBLIC_WS_URL: `${origin.replace("http:", "ws:")}/events`,
      },
    });
    return {
      close,
      distDir,
      lostRequests: () => lostRequests,
      origin,
      serve: (nextDir) => {
        servedDir = nextDir;
      },
      setApiOrigin: (nextApiOrigin) => {
        apiOrigin = nextApiOrigin;
      },
      setSilent: (silent) => {
        isSilent = silent;
        // The requests it kept would never end.
        if (!silent) server.closeAllConnections();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Copies a build as a later release would be: the same app under another
 * script name, with a page core and an engine that have other bytes and so
 * other names.
 */
export async function createNextRelease(distDir: string) {
  const nextDir = await mkdtemp(join(tmpdir(), "tearleads-next-release-"));
  await cp(distDir, nextDir, { recursive: true });
  const names = await readdir(nextDir);
  const find = (pattern: RegExp) => {
    const name = names.find((candidate) => pattern.test(candidate));
    if (!name) throw new Error(`No build file matches ${pattern}.`);
    return name;
  };
  const script = find(/^chunk-[a-z0-9]+\.js$/);
  const core = find(/^tearleads-core-[a-z0-9]+\.wasm$/);
  const nextScript = "chunk-next0000.js";
  const nextCore = "tearleads-core-next0000.wasm";
  const [engine, ...otherEngines] = await readdir(join(nextDir, "engine"));
  if (!engine || otherEngines.length > 0) {
    throw new Error("A build has exactly one engine.");
  }
  const nextEngine = "next0000";
  const cacheName = "tearleads-app-web-next";

  for (const name of ["index.html", "sw.js", script]) {
    const text = await readFile(join(nextDir, name), "utf8");
    await writeFile(
      join(nextDir, name === script ? nextScript : name),
      text
        .replaceAll(script, nextScript)
        .replaceAll(core, nextCore)
        .replaceAll(`/engine/${engine}/`, `/engine/${nextEngine}/`)
        .replace(/(?<=CACHE_NAME = ")[^"]+/, cacheName),
    );
  }
  // An empty custom section named "next" changes the bytes, not the module.
  const section = Buffer.from([0, 5, 4, ...Buffer.from("next")]);
  await writeFile(
    join(nextDir, nextCore),
    Buffer.concat([await readFile(join(nextDir, core)), section]),
  );
  const engineDir = join(nextDir, "engine", nextEngine);
  await rename(join(nextDir, "engine", engine), engineDir);
  const worker = join(engineDir, "engine-worker.js");
  await writeFile(worker, `${await readFile(worker, "utf8")}\n// next\n`);
  await rm(join(nextDir, script));
  await rm(join(nextDir, core));
  return {
    distDir: nextDir,
    enginePath: `/engine/${nextEngine}/engine-worker.js`,
    remove: () => rm(nextDir, { force: true, recursive: true }),
  };
}
