import { DocumentValueKind } from "@tearleads/core";
import { validateDocumentValueWithRust } from "../../utils/rustDocumentProjector";

/**
 * Conventions for the money and measurement values structured documents keep
 * as strings. An amount is a plain non-negative decimal ("1234.56") stored
 * beside its ISO 4217 currency code, never formatted or converted, so a sum or
 * comparison across currencies is never implied by what is stored.
 */

export const AMOUNT_FORMAT_MESSAGE = "Expected an amount like 1234.56.";
export const CURRENCY_CODE_FORMAT_MESSAGE =
  "Expected a three-letter currency code like USD.";
export const READING_FORMAT_MESSAGE = "Expected a number like 45120.";

export function isValidAmount(value: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.AMOUNT, value).valid;
}

export function isValidCurrencyCode(value: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.CURRENCY_CODE, value)
    .valid;
}

export function isValidReading(value: string): boolean {
  return validateDocumentValueWithRust(DocumentValueKind.READING, value).valid;
}

/** "120.00 USD" or "45120 mi"; blank when there is no value to qualify. */
export function formatValueWithUnit(value: string, unit: string): string {
  const shown = value.trim();
  if (shown.length === 0) return "";
  const suffix = unit.trim();
  return suffix.length > 0 ? `${shown} ${suffix}` : shown;
}
