import type { CoreWasmTransport } from "./transport";

/**
 * Default synchronous WASM transport for `@tearleads/core`.
 *
 * In Bun, Node, browsers, Capacitor, and Electrobun this resolves to the
 * self-contained `pkg/inline.js` module (lazily instantiated via `initSync`).
 * In Cloudflare Workers, `packages/api/wrangler.jsonc` aliases this specifier
 * to `packages/api/src/worker/core/index.ts`, which instantiates the static
 * `.wasm` import compiled by Wrangler at deploy time.
 */
export declare const defaultCoreTransport: CoreWasmTransport;
