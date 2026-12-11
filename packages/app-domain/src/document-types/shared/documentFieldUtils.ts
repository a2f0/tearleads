import { DocumentValueKind } from "@tearleads/core";
import { validateDocumentValueWithRust } from "../../utils/rustDocumentProjector";

// Strict YYYY-MM-DD calendar-date check — rejects impossible dates like
// 2024-02-30, backed by Rust `tearleads-client::projectors`.
export function isValidDateOnly(value: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.DATE_ONLY, value)
    .valid;
}

// Local wall-clock minute `YYYY-MM-DDTHH:MM`, backed by Rust.
export function isValidDatetimeLocal(value: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.DATETIME_LOCAL, value)
    .valid;
}

export function isTruthyStructuredField(value: string): boolean {
  return validateDocumentValueWithRust(
    DocumentValueKind.TRUTHY_STRUCTURED_FIELD,
    value,
  ).valid;
}
