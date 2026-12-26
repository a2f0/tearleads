// Loaded first by src/index.tsx so browser bundles provide `globalThis.process.env`
// without an inline <script> in index.html (which strict script-src CSP blocks).
const existingProcess: unknown = Reflect.get(globalThis, "process");
const processObject =
  typeof existingProcess === "object" && existingProcess !== null
    ? existingProcess
    : {};
if (existingProcess !== processObject) {
  Reflect.set(globalThis, "process", processObject);
}
const existingEnv: unknown = Reflect.get(processObject, "env");
if (typeof existingEnv !== "object" || existingEnv === null) {
  Reflect.set(processObject, "env", {});
}

// Tell /boot-recovery.js that the entry module ran, and clear its one-shot
// reload marker so a later deploy skew in the same tab can recover again.
Reflect.set(globalThis, "__tearleadsEntryLoaded", true);
try {
  globalThis.sessionStorage?.removeItem("tearleads:boot-recovery");
} catch {
  // Storage may be blocked (e.g., SecurityError in restricted browsing modes).
}
