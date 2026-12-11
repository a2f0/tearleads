import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "bun";
import Electrobun, { BrowserWindow, Utils } from "electrobun/bun";
import pdfjsPackage from "pdfjs-dist/package.json" with { type: "json" };
import { configureMainProcessDiagnostics } from "../diagnostics/mainProcess";
import { verifyLocalAppHostHeader } from "../nativeBridgeAuth";
import { createRendererBuildConfig } from "../rendererEnvironment";
import { planSaveFileRequest } from "../saveFileHandler";
import { planTelemetryConsentRequest } from "../telemetryConsentHandler";
import { installApplicationMenu } from "./applicationMenu";
import { attachExternalLinkHandler } from "./externalLinks";
import {
  createElectrobunNativeHost,
  DEFAULT_ELECTROBUN_KEYCHAIN_SERVICE,
} from "./nativeHost";
import { resolvePdfAssetPath } from "./pdfAssetPaths";

const packageDirEnvName = "TEARLEADS_ELECTROBUN_PACKAGE_DIR";
const pdfAssetPrefix = `/pdfjs/${pdfjsPackage.version}/`;
const isDev = process.env.NODE_ENV !== "production";
// Keep the origin stable across launches: OPFS and localStorage are scoped
// to its port. Stay off app-web's :3000 origin and its service workers.
const appServerHost = "127.0.0.1";
const appServerPort = 3002;
const allowedBridgeHost = `${appServerHost}:${appServerPort}`;
const allowedBridgeOrigin = `http://${allowedBridgeHost}`;
const requireNativeStorage =
  typeof TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED === "boolean"
    ? TEARLEADS_ELECTROBUN_NATIVE_STORAGE_REQUIRED
    : true;
// The user's anonymous-telemetry choice as the renderer last reported it (see
// ../telemetryConsentBridge); nothing is reported until it says yes.
let telemetryEnabled = false;
// Inert unless a release tier inlined its configuration; installed before the
// app server binds.
const mainDiagnostics = configureMainProcessDiagnostics(import.meta.url, {
  enabled: () => telemetryEnabled,
});
const keychainService =
  typeof TEARLEADS_ELECTROBUN_KEYCHAIN_SERVICE === "string" &&
  TEARLEADS_ELECTROBUN_KEYCHAIN_SERVICE.length > 0
    ? TEARLEADS_ELECTROBUN_KEYCHAIN_SERVICE
    : DEFAULT_ELECTROBUN_KEYCHAIN_SERVICE;
const nativeHost = createElectrobunNativeHost({
  allowedHost: allowedBridgeHost,
  allowedOrigin: allowedBridgeOrigin,
  keychainService,
  packageDir: process.env[packageDirEnvName],
  requireNativeStorage,
  userDataDir: Utils.paths.userData,
});
process.once("beforeExit", () => {
  void nativeHost.close();
});
process.once("exit", () => {
  nativeHost.closeSync();
});

function handleTelemetryConsentRequest(req: Request): Response | null {
  const plan = planTelemetryConsentRequest(req);
  if (plan.kind === "ignore") return null;
  if (plan.kind === "reject") {
    return new Response("Invalid telemetry consent", { status: plan.status });
  }
  telemetryEnabled = plan.enabled;
  return new Response(null, { status: 204 });
}

// The renderer's same-origin calls into the main process.
async function handleBridgeRequest(req: Request): Promise<Response | null> {
  return (
    (await nativeHost.handleRequest(req)) ??
    handleTelemetryConsentRequest(req) ??
    handleSaveFileRequest(req)
  );
}

// The renderer's WKWebView has no browser download destination, so the app posts
// a file's bytes here (same origin, see src/renderer/electrobunFileSaver.ts) and
// the main process writes them to the user's Downloads folder and reveals the
// result. The routing, CSRF gate, and path resolution live in ../saveFileHandler
// (unit-tested); this wrapper performs the disk write and reveal it plans.
async function handleSaveFileRequest(req: Request): Promise<Response | null> {
  const plan = await planSaveFileRequest(req, {
    downloadsDir: Utils.paths.downloads,
  });
  if (plan.kind === "ignore") {
    return null;
  }
  if (plan.kind === "reject") {
    return new Response(plan.message, { status: plan.status });
  }

  try {
    await Bun.write(plan.path, plan.bytes);
  } catch (error) {
    console.error("electrobun: failed to save downloaded file", error);
    mainDiagnostics?.captureError(error, "request-error");
    return new Response("Failed to save file", { status: 500 });
  }

  // Reveal where the download landed. A reveal failure must not fail the save,
  // whose bytes are already on disk.
  try {
    Utils.showItemInFolder(plan.path);
  } catch (error) {
    console.error("electrobun: failed to reveal downloaded file", error);
    mainDiagnostics?.captureError(error, "background-error");
  }

  return Response.json({ path: plan.path });
}

function getPackageSourcePath(
  packageRelativePath: string,
  moduleRelativeUrl: string,
) {
  const packageDir = process.env[packageDirEnvName];
  if (packageDir) {
    return resolve(packageDir, packageRelativePath);
  }

  return fileURLToPath(new URL(moduleRelativeUrl, import.meta.url));
}

// Resolve one of the SDK's SQLite worker files. Electrobun inlines this file
// into the app bundle, so in dev the SDK export cannot resolve from the bundle's
// location; resolve it from the workspace like the renderer entrypoint instead.
function getSqliteAssetPath(name: string): string {
  const packageDir = process.env[packageDirEnvName];
  if (packageDir) {
    return resolve(packageDir, "../client-sdk/dist/sqlite", name);
  }

  return fileURLToPath(
    import.meta.resolve(`@tearleads/client-sdk/sqlite/${name}`),
  );
}

function matchPdfAsset(pathname: string): RegExpExecArray | null {
  return pathname.startsWith(pdfAssetPrefix)
    ? /^(cmaps|wasm|standard_fonts)\/([A-Za-z0-9._-]+)$/.exec(
        pathname.slice(pdfAssetPrefix.length),
      )
    : null;
}

async function servePdfAsset(
  pdfPackageDir: string | undefined,
  relativePath: string,
): Promise<Response> {
  const assetPath = resolvePdfAssetPath(
    pdfPackageDir,
    relativePath,
    import.meta.url,
  );
  if (!(await isRegularFile(assetPath))) {
    return new Response("Not found", { status: 404 });
  }
  const file = Bun.file(assetPath);
  return new Response(file, {
    headers: { "Content-Type": file.type || "application/octet-stream" },
  });
}

async function isRegularFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function getPackagedViewAssetPath(viewDir: string, pathname: string) {
  const assetPathname = pathname === "/" ? "/index.html" : pathname;
  let decodedPathname: string;

  try {
    decodedPathname = decodeURIComponent(assetPathname);
  } catch {
    return null;
  }

  if (decodedPathname.includes("\0")) {
    return null;
  }

  try {
    const assetPath = resolve(viewDir, `.${decodedPathname}`);
    const relativePath = relative(viewDir, assetPath);

    if (
      relativePath === ".." ||
      relativePath.startsWith(`..${sep}`) ||
      isAbsolute(relativePath)
    ) {
      return null;
    }

    return assetPath;
  } catch {
    return null;
  }
}

function createPackagedServerConfig() {
  const viewDir = fileURLToPath(new URL("../views/mainview/", import.meta.url));
  const indexPath = resolve(viewDir, "index.html");

  return {
    async fetch(req: Request) {
      if (!verifyLocalAppHostHeader(req, allowedBridgeHost)) {
        return new Response("Forbidden", { status: 403 });
      }

      const bridgeResponse = await handleBridgeRequest(req);
      if (bridgeResponse) {
        return bridgeResponse;
      }

      const { pathname } = new URL(req.url);
      const assetPath = getPackagedViewAssetPath(viewDir, pathname);

      if (!assetPath) {
        return new Response("Not found", { status: 404 });
      }

      const fileExists = await isRegularFile(assetPath);
      if (!fileExists && /\.[a-z0-9]+$/i.test(pathname)) {
        return new Response("Not found", { status: 404 });
      }

      const responsePath = fileExists ? assetPath : indexPath;
      const responseFile = Bun.file(responsePath);

      return new Response(responseFile, {
        headers: {
          "Content-Type": responseFile.type || "application/octet-stream",
        },
      });
    },
  };
}

async function createDevServerConfig() {
  // Build the desktop renderer directly in dev. Reusing app-web's entrypoint
  // also reuses app-web's service-worker assumptions, which can affect the
  // desktop shell when stale :3000 browser state exists.
  const webEntrypoint = getPackageSourcePath(
    "src/renderer/index.html",
    "../renderer/index.html",
  );

  const webBuild = await Bun.build(
    createRendererBuildConfig(process.env, webEntrypoint),
  );

  if (!webBuild.success || webBuild.outputs.length === 0) {
    throw new Error("Web build failed", { cause: webBuild.logs });
  }

  // Read the SQLite worker files into memory once. Beyond avoiding a
  // per-request file open, this makes a missing or misresolved file fail fast
  // at startup rather than hanging every request for it (a streaming Bun.file
  // of a nonexistent path never completes).
  const engineWorkerScript = await Bun.file(
    getSqliteAssetPath("engine-worker.js"),
  ).arrayBuffer();
  const workerScript = await Bun.file(
    getSqliteAssetPath("worker.js"),
  ).arrayBuffer();
  const sqliteWasm = await Bun.file(
    getSqliteAssetPath("sqlite3.wasm"),
  ).arrayBuffer();
  const engineWasm = await Bun.file(
    getSqliteAssetPath("tearleads_engine_wasm.wasm"),
  ).arrayBuffer();
  const pdfPackageDir = process.env[packageDirEnvName];
  const pdfWorker = await Bun.file(
    resolvePdfAssetPath(
      pdfPackageDir,
      "legacy/build/pdf.worker.min.mjs",
      import.meta.url,
    ),
  ).arrayBuffer();

  const webOutputs = new Map(
    webBuild.outputs.map((output) => [
      output.path === "./index.html" ? "/" : output.path.slice(1),
      output,
    ]),
  );

  const indexOutput = webOutputs.get("/");
  if (!indexOutput) {
    throw new Error("Missing built index.html response");
  }

  const staticDevAssets = new Map<
    string,
    { readonly bytes: ArrayBuffer; readonly contentType: string }
  >([
    [
      "/engine-worker.js",
      { bytes: engineWorkerScript, contentType: "application/javascript" },
    ],
    [
      "/worker.js",
      { bytes: workerScript, contentType: "application/javascript" },
    ],
    [
      `${pdfAssetPrefix}pdf.worker.js`,
      { bytes: pdfWorker, contentType: "application/javascript" },
    ],
    ["/sqlite3.wasm", { bytes: sqliteWasm, contentType: "application/wasm" }],
    [
      "/tearleads_engine_wasm.wasm",
      { bytes: engineWasm, contentType: "application/wasm" },
    ],
  ]);

  return {
    async fetch(req: Request) {
      if (!verifyLocalAppHostHeader(req, allowedBridgeHost)) {
        return new Response("Forbidden", { status: 403 });
      }

      const bridgeResponse = await handleBridgeRequest(req);
      if (bridgeResponse) {
        return bridgeResponse;
      }

      const { pathname } = new URL(req.url);
      const staticAsset = staticDevAssets.get(pathname);
      if (staticAsset) {
        return new Response(staticAsset.bytes, {
          headers: { "Content-Type": staticAsset.contentType },
        });
      }

      const pdfAsset = matchPdfAsset(pathname);
      if (pdfAsset) {
        const [, directory, name] = pdfAsset;
        return servePdfAsset(pdfPackageDir, `${directory}/${name}`);
      }

      const webOutput = webOutputs.get(pathname) ?? indexOutput;
      return new Response(webOutput, {
        headers: { "Content-Type": webOutput.type },
      });
    },
  };
}

const appServer = serve({
  hostname: appServerHost,
  port: appServerPort,
  ...(isDev ? await createDevServerConfig() : createPackagedServerConfig()),
  ...(isDev
    ? {
        development: {
          hmr: true,
          console: true,
        },
      }
    : {}),
});

console.log(`Electrobun app server running at ${appServer.url}`);

installApplicationMenu(TEARLEADS_ELECTROBUN_APP_NAME);

const mainWindow = new BrowserWindow({
  frame: {
    height: 800,
    width: 1200,
    x: 0,
    y: 0,
  },
  preload: nativeHost.preloadScript,
  title: TEARLEADS_ELECTROBUN_APP_NAME,
  url: appServer.url.href,
});

// Electrobun 2 emits `new-window-open-<webviewId>` on the default-exported
// `Electrobun.events` EventEmitter (while `BrowserView.on` omits
// `"new-window-open"` from its narrow event union). Verified against the
// pinned Electrobun devkit by `tsc --build`.
attachExternalLinkHandler(Electrobun.events, mainWindow, (url) =>
  Utils.openExternal(url),
);
