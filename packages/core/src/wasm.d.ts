import type { CoreWasmTransport } from "./transport";

/**
 * Default synchronous WASM transport for `@tearleads/core`.
 *
 * In Bun, Node, Capacitor, Electrobun, and bundles of the SDK this resolves to
 * the self-contained `pkg/inline.js` module (lazily instantiated via
 * `initSync`). The production web build resolves it to
 * `packages/app-web/src/page-core/webCoreTransport.ts`, which downloads the
 * `.wasm` as a file of its own.
 * In Cloudflare Workers, `packages/api/wrangler.jsonc` aliases this specifier
 * to `packages/api/src/worker/core/index.ts`, which instantiates the static
 * `.wasm` import compiled by Wrangler at deploy time.
 */
export declare const defaultCoreTransport: CoreWasmTransport;
