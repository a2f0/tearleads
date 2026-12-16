export class ProjectionVerificationCancelledError extends Error {
  constructor() {
    super("Projection verification generation expired");
    this.name = "ProjectionVerificationCancelledError";
  }
}

const projectionVerificationCancellation =
  new ProjectionVerificationCancelledError();

export function isProjectionVerificationCancelledError(
  error: unknown,
): error is ProjectionVerificationCancelledError {
  return (
    error === projectionVerificationCancellation ||
    error instanceof ProjectionVerificationCancelledError
  );
}
