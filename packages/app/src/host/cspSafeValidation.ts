import { configureCspSafeValidation } from "@tearleads/validators/cspSafeValidation";

// Must run before any schema module evaluates so Zod never probes `new Function`
// under a strict script-src CSP without 'unsafe-eval'.
configureCspSafeValidation();
