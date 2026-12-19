// The production build resolves `@tearleads/core/wasm` to this module
// (scripts/pageCoreAsset.ts), so the page's WebAssembly is a file of its own
// instead of base64 in the script. Callers are synchronous, and some app
// modules call the core while they load. Waiting here holds back every module
// that imports this one until the file is ready.
import type { CoreWasmTransport } from "@tearleads/core";
import { createWasmTransport } from "@tearleads/core/pkg/syncGlue.js";
import { loadPageCore } from "./loadPageCore";

const pageCore = await loadPageCore(process.env.BUN_PUBLIC_PAGE_CORE_URL);

export const defaultCoreTransport: CoreWasmTransport = createWasmTransport(
  () => pageCore,
);
