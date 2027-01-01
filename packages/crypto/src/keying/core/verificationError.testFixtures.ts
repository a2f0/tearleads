import { expect } from "bun:test";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
  type KeyingVerificationResult,
} from "../index";

/** The value of a verification that must succeed, or its refusal, thrown. */
export function expectVerified<T>(result: KeyingVerificationResult<T>): T {
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

export function expectVerificationError<T>(
  result: KeyingVerificationResult<T>,
  code: KeyingVerificationCode,
  message?: string,
) {
  if (result.ok) {
    throw new Error("Expected verification to fail");
  }

  expect(result.error.code).toBe(code);
  if (message !== undefined) {
    expect(result.error.message).toBe(message);
  }
}

export function expectThrowsVerification(
  run: () => unknown,
  code: KeyingVerificationCode,
  message?: string,
): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(KeyingVerificationError);
  if (!(caught instanceof KeyingVerificationError)) {
    throw new Error("Expected KeyingVerificationError");
  }
  expect(caught.code).toBe(code);
  if (message !== undefined) {
    expect(caught.message).toBe(message);
  }
}
