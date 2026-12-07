import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import type { DocumentAccessEventBody } from "./documentAccessTypes";
import { linkSetBody } from "./documentAccessWire";

/**
 * What a `document.link` or `document.unlink` event says it does, as
 * `@tearleads/core` normalizes it in one call.
 */
export function normalizeDocumentAccessEventBody(
  value: KeyingCanonicalJson,
): DocumentAccessEventBody {
  return linkSetBody(value);
}
