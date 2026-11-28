// Loaded first by src/index.tsx so browser bundles provide `globalThis.process.env`
// without an inline <script> in index.html (which strict script-src CSP blocks).
const runtimeGlobal = globalThis as {
  process?: { env?: Record<string, string | undefined> };
};
runtimeGlobal.process ??= {};
runtimeGlobal.process.env ??= {};
