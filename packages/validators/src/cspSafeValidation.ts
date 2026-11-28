import { z } from "zod";

/**
 * Disables Zod's `new Function` JIT probe in browser shells so strict
 * `script-src` CSP headers without `'unsafe-eval'` never emit noisy
 * `securitypolicyviolation` reports when the first schema initializes.
 *
 * Kept on its own zero-schema subpath so callers can evaluate it before any
 * `z.object(...)` schema module runs.
 */
export function configureCspSafeValidation(): void {
  z.config({ jitless: true });
}
