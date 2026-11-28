import { configureCspSafeValidation } from "@tearleads/validators/cspSafeValidation";

// Zod reads `globalConfig.jitless` when the first `z.object(...)` initializes
// (which happens at module load for top-level schemas), so evaluate this first
// to prevent noisy `new Function` CSP violation reports.
configureCspSafeValidation();
