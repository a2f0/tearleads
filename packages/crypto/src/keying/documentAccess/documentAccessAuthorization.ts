import type { VerifiedAccessEvent } from "../access/accessEventTypes";
import { throwVerification } from "../core/shared";

/*
 * `@tearleads/core` owns this rule (`require_event_dependency` in
 * `keying/document/access/scope.rs`) and applies it wherever a document
 * access verifier needs it. This copy remains for the container KEK target
 * derivations, which are still TypeScript; it goes when they move.
 */
export function requireEventDependency(input: {
  readonly event: VerifiedAccessEvent;
  readonly manifestHash: string;
  readonly label: string;
}): void {
  if (
    !input.event.event.dependencyManifestHashes.includes(input.manifestHash)
  ) {
    throwVerification(
      "missing_dependency",
      `${input.label} manifest hash is not signed as an event dependency`,
    );
  }
}
