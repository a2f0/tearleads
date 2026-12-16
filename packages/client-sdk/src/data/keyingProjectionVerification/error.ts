import { isKeyingVerificationError } from "../shared/securityIncidents";

export function rethrowKeyingVerificationError(error: unknown): void {
  if (isKeyingVerificationError(error)) {
    throw error;
  }
}
