import type { BenchmarkSuite } from "../suite";
import { canonicalSuite } from "./canonical";
import { clientEngineSuite } from "./clientEngine";
import { envelopeSuite } from "./envelope";
import { hashSuite } from "./hash";
import { identitySuite } from "./identity";
import { keyingContainerSuite } from "./keyingContainer";
import { keyingDocumentSuite } from "./keyingDocument";
import { keyingPrincipalSuite } from "./keyingPrincipal";
import { keyingUserDeviceSuite } from "./keyingUserDevice";
import { pqcSuite } from "./pqc";
import { transparencySuite } from "./transparency";

/**
 * Every benchmark suite, in the order the migration reaches them. A slice
 * wires its Rust arm and flips its backend in its own suite file; this list
 * changes only when a slice is added.
 */
export const BENCHMARK_SUITES: readonly BenchmarkSuite[] = [
  pqcSuite,
  hashSuite,
  identitySuite,
  envelopeSuite,
  canonicalSuite,
  transparencySuite,
  keyingDocumentSuite,
  keyingContainerSuite,
  keyingPrincipalSuite,
  keyingUserDeviceSuite,
  clientEngineSuite,
];
